"""Lossless PCM slicing and resumable, bounded ASR jobs.

Offsets come from actual WAV sample counts, never from `chunk_index * 5 min`.
No audio overlap => repeated real speech is never removed by text deduplication.
"""
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import wave

from ..ai.batches import ordered_batches
from ..ai.provider import windows_no_window_kwargs
from ..models import TranscriptSegment
from ..progress import report
from ..errors import error_operation
from ..storage import write_text
from .bailian import BailianAsr
from .config import AsrError

RATE = 16000


def ffmpeg_binary(custom: str = "") -> str:
    if custom:
        if (not isinstance(custom, str) or len(custom) > 4096
                or any(ord(char) < 32 or ord(char) == 127 for char in custom)
                or not Path(custom).is_absolute()):
            raise AsrError("The FFmpeg path is invalid. Select the program again in Settings", code="configuration_invalid", stage="audio", action="setup")
        candidate = Path(custom)
        if not candidate.is_file() or not os.access(candidate, os.X_OK):
            raise AsrError("The selected FFmpeg is missing or not executable. Select the program again in Settings", code="dependency_missing", stage="audio", action="setup")
        return str(candidate.resolve())
    candidate = shutil.which("ffmpeg")
    if candidate:
        return candidate
    for value in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"):
        if os.path.isfile(value) and os.access(value, os.X_OK):
            return value
    raise AsrError("Splitting long audio needs FFmpeg. Install it and try again, or choose whole-file transcription in the advanced speech recognition settings",
                   code="dependency_missing", stage="audio", action="setup")


def digest(path: Path) -> str:
    result = sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


@dataclass(frozen=True)
class AudioPart:
    path: Path
    offset_ms: int
    duration_ms: int
    checksum: str


def _manifest_parts(folder: Path) -> list[AudioPart]:
    try:
        if folder.is_symlink() or (folder / "manifest.json").is_symlink():
            raise ValueError()
        data = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
        if data.get("version") != 1 or not data.get("parts"):
            raise ValueError()
        parts = []
        samples = 0
        for entry in data["parts"]:
            filename = entry["filename"]
            if Path(filename).name != filename or not filename.endswith(".wav"):
                raise ValueError()
            file = folder / filename
            if file.is_symlink() or not file.is_file():
                raise ValueError()
            with wave.open(str(file), "rb") as wav:
                if wav.getframerate() != RATE or wav.getnchannels() != 1 or wav.getsampwidth() != 2:
                    raise ValueError()
                frames = wav.getnframes()
            if frames != entry["frames"] or frames <= 0 or digest(file) != entry["sha256"]:
                raise ValueError()
            start, end = round(samples * 1000 / RATE), round((samples + frames) * 1000 / RATE)
            parts.append(AudioPart(file, start, end - start, entry["sha256"]))
            samples += frames
        return parts
    except (ValueError, TypeError, KeyError, OSError, wave.Error) as exc:
        raise AsrError("The audio segment cache is incomplete or was modified. Processing stopped so an old transcription is not attached to new audio") from exc


@error_operation("audio")
def split_audio(audio: Path, folder: Path, *, minutes: int, duration_ms: int, progress=None, ffmpeg_path: str = "") -> list[AudioPart]:
    target = folder / f"parts-v1-{minutes * 60}"
    if target.exists() or target.is_symlink():
        return _manifest_parts(target)
    binary = ffmpeg_binary(ffmpeg_path) if ffmpeg_path else ffmpeg_binary()
    # PCM 16kHz mono s16 costs 32 kB/s. Bound local disk expansion before decoding.
    expected_bytes = duration_ms * 32
    if shutil.disk_usage(folder).free < expected_bytes * 1.2 + 20 * 1024 * 1024:
        raise AsrError("Not enough free disk space to split the audio. Free some space and try again", code="storage_full")
    report(progress, "audio_split", f"Splitting the audio track into about {minutes}-minute segments (no video is downloaded)")
    with TemporaryDirectory(prefix=".split-", dir=folder) as tmp:
        stage = Path(tmp)
        ffmpeg_env = {
            key: value for key, value in os.environ.items()
            if key not in {"LINKREAD_API_TOKEN", "LINKREAD_ASR_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"}
        }
        try:
            subprocess.run([
                binary, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                "-i", str(audio), "-map", "0:a:0", "-vn", "-ac", "1", "-ar", str(RATE),
                "-c:a", "pcm_s16le", "-f", "segment", "-segment_time", str(minutes * 60),
                "-reset_timestamps", "1", str(stage / "part-%04d.wav"),
            ], check=True, env=ffmpeg_env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                timeout=max(120, min(1800, duration_ms // 1000)), **windows_no_window_kwargs())
        except FileNotFoundError as exc:
            raise AsrError("FFmpeg was not found. Install it and try again", code="dependency_missing", action="setup") from exc
        except (subprocess.SubprocessError, OSError) as exc:
            raise AsrError("Splitting the audio failed or timed out. The original audio track was kept, and no billed transcription was submitted") from exc
        entries = []
        samples = 0
        raw_parts = []
        for file in sorted(stage.glob("part-*.wav")):
            with wave.open(str(file), "rb") as wav:
                if wav.getframerate() != RATE or wav.getnchannels() != 1 or wav.getsampwidth() != 2:
                    raise AsrError("An audio segment format is unsupported. Nothing was submitted for transcription")
                frames = wav.getnframes()
            if frames:
                checksum = digest(file)
                start, end = round(samples * 1000 / RATE), round((samples + frames) * 1000 / RATE)
                entries.append({"filename": file.name, "frames": frames, "sha256": checksum})
                raw_parts.append((file.name, start, end - start, checksum))
                samples += frames
        if not entries:
            raise AsrError("An audio segment is empty. Nothing was submitted for transcription")
        write_text(stage / "manifest.json", json.dumps({"version": 1, "parts": entries}))
        stage.rename(target)
    parts = [AudioPart(target / name, start, duration, checksum) for name, start, duration, checksum in raw_parts]
    report(progress, "audio_split_done", f"Audio split into {len(parts)} segments of about {minutes} minutes each")
    return parts


def transcribe_parts(parts: list[AudioPart], config, *, progress=None, workers=2, cancel=None) -> list[TranscriptSegment]:
    total = len(parts)
    report(progress, "asr_chunks_start", f"Starting segment transcription: {total} segments, at most {min(workers, total)} at a time", completed=0, total=total)

    def process(index: int, part: AudioPart):
        result_file = part.path.with_suffix(".result.json")
        state_file = part.path.with_suffix(".task.json")
        if result_file.is_symlink() or state_file.is_symlink():
            raise AsrError("The segment transcription cache cannot be a symbolic link")
        if result_file.is_file():
            try:
                data = json.loads(result_file.read_text(encoding="utf-8"))
                if data["sha256"] != part.checksum:
                    raise ValueError()
                local = [TranscriptSegment.model_validate(row) for row in data["segments"]]
            except (ValueError, KeyError, TypeError) as exc:
                raise AsrError("A segment recognition result does not match the audio. It was not resubmitted to avoid duplicate charges") from exc
            report(progress, "asr_chunk_reuse", f"Segment {index}/{total} was reused and needs no new transcription")
        else:
            def feedback(event):
                # A single chunk's asr_done/upload_done must not complete the entire lane.
                report(progress, "asr_chunk_progress", f"Segment {index}/{total} · {event.message}")
            report(progress, "asr_chunk_progress", f"Processing segment {index}/{total}")
            client = BailianAsr(config)
            local = (
                client.transcribe(part.path, state_file, progress=feedback, allow_empty=True, cancel=cancel)
                if cancel is not None and type(client).transcribe is BailianAsr.transcribe
                else client.transcribe(part.path, state_file, progress=feedback, allow_empty=True)
            )
            # Store completed silent chunks too: silence is not a reason to recharge.
            write_text(result_file, json.dumps({"sha256": part.checksum,
                "segments": [row.model_dump() for row in local]}, ensure_ascii=False))
        shifted = []
        for sentence in local:
            if sentence.start_ms > part.duration_ms + 1000 or (sentence.end_ms or 0) > part.duration_ms + 1000:
                raise AsrError("A segment recognition result returned timestamps outside the audio")
            raw_start = min(sentence.start_ms, part.duration_ms)
            raw_end = min(sentence.end_ms, part.duration_ms) if sentence.end_ms is not None else None
            if raw_end is not None and raw_end < raw_start:
                raw_end = raw_start
            shifted.append(TranscriptSegment(
                start_ms=part.offset_ms + raw_start,
                end_ms=part.offset_ms + raw_end if raw_end is not None else None,
                text=sentence.text,
            ))
        return shifted

    def done(index, count):
        report(progress, "asr_chunk_done", f"Completed {count}/{total} segments (segment {index} done)", completed=count, total=total)
    results = ordered_batches(parts, process, workers=workers, on_complete=done, cancel=cancel)
    sentences = sorted([item for result in results for item in result], key=lambda x: x.start_ms)
    if not sentences:
        raise AsrError("All audio segments were processed, but no usable sentences were recognized")
    report(progress, "asr_done", f"Segment transcription complete: {total} segments, {len(sentences)} sentences", completed=total, total=total)
    return sentences
