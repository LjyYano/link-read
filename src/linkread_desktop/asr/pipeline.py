"""Download a single authorized audio track, transcribe and cache the transcript."""
from hashlib import sha256
import json
import shutil
from pathlib import Path
import time
from urllib.parse import urlsplit

from ..errors import LinkReadError, error_operation
from ..fs_safe import file_lock, set_private_mode
from ..links import APPLE_PODCAST_HOSTS
from ..extractors.youtube import _QuietLogger, _cookie_options
from ..metadata import canonical_video_url, thumbnail_url
from ..models import SourceInfo, TranscriptDocument
from ..pipeline import video_source_key
from ..progress import report
from ..storage import write_text
from .bailian import BailianAsr, MAX_AUDIO_BYTES
from .config import AsrConfig, AsrError, api_root
from .segments import ffmpeg_binary, split_audio, transcribe_parts, _manifest_parts


@error_operation("audio")
def download_audio(url, folder, config, *, progress=None, auth_options=None):
    if urlsplit(url).hostname in APPLE_PODCAST_HOSTS:
        from ..extractors.apple_podcasts import download_episode_audio
        return download_episode_audio(url, folder, config, progress=progress)
    try:
        return _download_audio_track(url, folder, config, progress, auth_options)
    except LinkReadError as exc:
        if not auth_options or exc.code != "audio_unavailable":
            raise
    # YouTube can withhold every media URL from a signed-in session (SABR-only streaming
    # for some accounts) while the public session still receives audio.
    report(progress, "audio_retry", "The signed-in session offered no audio. Retrying without YouTube cookies")
    return _download_audio_track(url, folder, config, progress, None)


def _download_audio_track(url, folder, config, progress, auth):
    """Fetch one audio-only track, using the given YouTube cookie options."""
    try:
        from yt_dlp import YoutubeDL
    except ImportError as exc:
        raise AsrError("Downloading audio needs yt-dlp. Check that the desktop backend is fully installed") from exc
    download_limit = 2 * 1024**3 if config.chunk_minutes else MAX_AUDIO_BYTES
    last = 0.0
    def hook(event):
        nonlocal last
        size = event.get("downloaded_bytes", 0)
        if size > download_limit:
            raise AsrError(f"The audio track exceeds the download limit of {download_limit // 1048576} MB. Download stopped")
        if event.get("status") == "downloading" and time.monotonic() - last > 1:
            total = event.get("total_bytes") or event.get("total_bytes_estimate")
            text = f"Downloading audio: {size / 1048576:.1f} MB"
            if total:
                text += f" / {total / 1048576:.1f} MB"
            report(progress, "audio_download", text)
            last = time.monotonic()
    opts = {"format": "bestaudio[ext=m4a]/bestaudio", "noplaylist": True,
            "quiet": True, "no_warnings": True, "logger": _QuietLogger(),
            "socket_timeout": 20, "retries": 2, "fragment_retries": 2,
            "outtmpl": str(folder / "audio.%(ext)s"), "max_filesize": download_limit,
            "progress_hooks": [hook], "overwrites": False,
            # A session without any selectable track is reported below instead of raised by yt-dlp.
            "ignore_no_formats_error": True}
    opts.update(auth or {})
    report(progress, "audio_download", "Fetching an accessible audio track (no video is downloaded)")
    try:
        with YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
            if not isinstance(info, dict) or info.get("_type") in {"playlist", "multi_video"} or info.get("is_live"):
                raise AsrError("Speech recognition supports only a single finished video, not live streams or playlists")
            if not info.get("format_id"):
                raise AsrError("The source did not offer a downloadable audio track for this session, so nothing was downloaded or submitted. Try again later, check your sign-in status or network, or import a subtitle file.",
                               code="audio_unavailable")
            duration = info.get("duration")
            if not isinstance(duration, (int, float)) or not 0 < duration <= config.max_minutes * 60:
                raise AsrError(f"The video duration is unknown or exceeds the {config.max_minutes}-minute transcription limit; nothing was downloaded or submitted for transcription")
            if config.chunk_minutes and duration > config.chunk_minutes * 60:
                # Check the selected local tool before downloading or charging.
                ffmpeg_binary(config.ffmpeg_path) if config.ffmpeg_path else ffmpeg_binary()
            expected = ydl.prepare_filename(info)
            ydl.process_info(info)
            audio = Path(info.get("filepath") or expected)
            if audio.is_symlink() or audio.parent.resolve() != folder.resolve() or not audio.is_file():
                raise AsrError("The audio download did not finish. Try again")
            if not 0 < audio.stat().st_size <= download_limit:
                raise AsrError("The downloaded audio is empty or exceeds the download limit")
            # Audio-only selection never falls back to downloading a full video.
            description = info.get("description")
            description = description if isinstance(description, str) and description.strip() else None
            source = SourceInfo(platform="bilibili" if "bilibili.com" in url else "youtube",
                                title=info.get("title") or "未命名视频", url=url,
                                video_id=video_source_key(url).split("-", 1)[1] if video_source_key(url) else None,
                                author=info.get("uploader") or info.get("channel"),
                                duration_ms=round(duration * 1000), thumbnail_url=thumbnail_url(info.get("thumbnail")),
                                description=description, description_format="text" if description is not None else None)
            if source.platform == "bilibili":
                source.video_id = source.video_id.rsplit("-p", 1)[0]
            report(progress, "audio_download_done", "Audio downloaded")
            return audio, source
    except LinkReadError:
        for partial in folder.glob("audio.*"):
            if partial.name != "audio.json" and not partial.is_symlink():
                partial.unlink(missing_ok=True)
        raise
    except Exception as exc:
        for partial in folder.glob("audio.*"):
            if partial.name != "audio.json" and not partial.is_symlink():
                partial.unlink(missing_ok=True)
        # yt-dlp's error can contain signed media URLs or local Cookie paths.
        raise AsrError("The audio track download failed. Check access permissions and the network, or update yt-dlp; sign-in and paid restrictions are not bypassed") from exc


@error_operation("asr")
def transcribe_video(source, config: AsrConfig, *, cache_dir: Path, progress=None,
                     cookies_from_browser=None, cookies_file=None, cancel=None) -> TranscriptDocument:
    token = config.credential()
    url = canonical_video_url(source)
    key = video_source_key(url)
    account = sha256(token.encode()).hexdigest()
    normalized_base = api_root(config.base_url)
    fingerprint = sha256(f"{key}\n{normalized_base}\n{config.model}\n{account}".encode()).hexdigest()
    folder = cache_dir / fingerprint
    if cache_dir.is_symlink() or folder.is_symlink():
        raise AsrError("The ASR cache folder cannot be a symbolic link")
    cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    with file_lock(cache_dir / f".{fingerprint}.lock"):
        if folder.is_symlink():
            raise AsrError("The ASR cache folder cannot be a symbolic link")
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        set_private_mode(folder, 0o700)
        for path in folder.iterdir():
            if path.is_symlink():
                raise AsrError("The ASR cache contains an unsafe symbolic link")
        result_file = folder / "transcript.json"
        if result_file.is_file():
            raw = TranscriptDocument.model_validate_json(result_file.read_text(encoding="utf-8"))
            if video_source_key(raw.source.url or "") != key or raw.transcript_source != "asr":
                raise AsrError("The ASR cache does not match this video or podcast episode")
            report(progress, "asr_reuse", "Reused the speech recognition subtitles. Nothing was uploaded or billed again")
            return raw
        report(progress, "asr_start", "No readable public subtitles. Preparing speech transcription")
        metadata = folder / "audio.json"
        if metadata.is_file():
            data = json.loads(metadata.read_text(encoding="utf-8"))
            audio = folder / data["filename"]
            if audio.parent != folder or not audio.is_file():
                raise AsrError("The audio cache is unavailable. Check the ASR cache folder")
            info = SourceInfo.model_validate(data["source"])
            report(progress, "audio_download_done", "Reused the downloaded audio")
        else:
            if shutil.disk_usage(folder).free < 512 * 1024 * 1024:
                raise AsrError("Not enough free disk space (at least 512 MB is needed). Free some space and try again", code="storage_full")
            auth = _cookie_options(cookies_from_browser, cookies_file)
            audio, info = download_audio(url, folder, config, progress=progress, auth_options=auth)
            write_text(metadata, json.dumps({"filename": audio.name, "source": info.model_dump()}, ensure_ascii=False))
        # An already submitted legacy whole-audio job always resumes; do not create
        # extra chunk jobs merely because the new default is 5-minute segmentation.
        pending_parts = [path for path in sorted(folder.glob("parts-v1-*"))
                         if path.is_dir() and (list(path.glob("*.task.json")) or list(path.glob("*.result.json")))]
        if pending_parts and not (folder / "task.json").exists():
            report(progress, "asr_resume", "Continuing the previous splitting plan to avoid duplicate charges after changing the segment length")
            parts = _manifest_parts(pending_parts[0])
            segments = transcribe_parts(parts, config, progress=progress, workers=2, cancel=cancel)
        elif (config.chunk_minutes and (info.duration_ms or 0) > config.chunk_minutes * 60_000
                and not (folder / "task.json").exists()):
            parts = split_audio(audio, folder, minutes=config.chunk_minutes,
                                duration_ms=info.duration_ms, progress=progress, ffmpeg_path=config.ffmpeg_path)
            segments = transcribe_parts(parts, config, progress=progress, workers=2, cancel=cancel)
        else:
            client = BailianAsr(config)
            segments = (
                client.transcribe(audio, folder / "task.json", progress=progress, cancel=cancel)
                if cancel is not None and type(client).transcribe is BailianAsr.transcribe
                else client.transcribe(audio, folder / "task.json", progress=progress)
            )
        raw = TranscriptDocument(schema_version="1.1", source=info, transcript_source="asr", segments=segments)
        write_text(result_file, raw.model_dump_json(indent=2, exclude_none=True))
        # Keep only the reusable transcript after success; no raw audio kept long-term.
        for part_dir in folder.glob("parts-v1-*"):
            if part_dir.is_dir() and not part_dir.is_symlink():
                shutil.rmtree(part_dir, ignore_errors=True)
        audio.unlink(missing_ok=True)
        metadata.unlink(missing_ok=True)
        (folder / "task.json").unlink(missing_ok=True)
        return raw
