"""Validated source dispatch; URLs are normalized before platform extractors run."""

import re
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .errors import ExtractionError, SubtitleLoginRequiredError, SubtitleUnavailableError, UnsupportedSourceError
from .asr.config import AsrConfig
from .extractors.bilibili import BILIBILI_SHORT_HOSTS, BILIBILI_VIDEO_HOSTS, bilibili_video_part, extract_bilibili
from .extractors.local import extract_local
from .extractors.youtube import extract_youtube
from .models import SourceInfo, TranscriptDocument
from .links import pasted_url, canonical_link, apple_podcast_ids, APPLE_PODCAST_HOSTS
from .progress import ProgressCallback, report

_YOUTUBE_DOMAINS = {
    "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com",
    "youtu.be", "www.youtu.be",
}
_BILIBILI_DOMAINS = BILIBILI_VIDEO_HOSTS | BILIBILI_SHORT_HOSTS
_VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}\Z")


def _normalize_video_url(raw: str) -> str:
    return pasted_url(raw)


def _canonical_youtube_url(url: str) -> str:
    return canonical_link(url)


def video_source_key(source: str) -> str | None:
    """Identify a video or podcast episode without contacting the platform."""
    text = _normalize_video_url(source)
    parsed = urlsplit(text)
    if parsed.scheme == "https" and parsed.hostname in _YOUTUBE_DOMAINS | _BILIBILI_DOMAINS | APPLE_PODCAST_HOSTS:
        text = canonical_link(text)
        parsed = urlsplit(text)
        if parsed.hostname in APPLE_PODCAST_HOSTS:
            show_id, episode_id, _ = apple_podcast_ids(text)
            return f"apple-podcasts-{show_id}-{episode_id}"
        if parsed.hostname in _YOUTUBE_DOMAINS:
            video_id = _canonical_youtube_url(text).rsplit("=", 1)[1]
            return f"youtube-{video_id}"
        if parsed.hostname in BILIBILI_VIDEO_HOSTS:
            video_id, part = bilibili_video_part(text)
            return f"bilibili-{video_id}-p{part}"
    return None


def extract(
    source: str | Path, *, progress: ProgressCallback | None = None,
    cookies_from_browser: str | None = None,
    cookies_file: Path | None = None,
    asr: AsrConfig | None = None, asr_cache_dir: Path | None = None,
) -> TranscriptDocument:
    text = _normalize_video_url(str(source))
    def with_fallback(call, url):
        try:
            return call()
        except (SubtitleUnavailableError, SubtitleLoginRequiredError) as exc:
            subtitle_login = isinstance(exc, SubtitleLoginRequiredError)
            if subtitle_login and (asr is None or urlsplit(url).hostname not in _BILIBILI_DOMAINS):
                raise
            if asr is None:
                raise SubtitleUnavailableError("No usable subtitles are available for this source. Import subtitles or enable speech recognition in Settings.") from exc
            metadata = exc.source if isinstance(exc.source, SourceInfo) else None
            requested_key = video_source_key(url)
            metadata_key = video_source_key(metadata.url or "") if metadata is not None else None
            if metadata is not None and requested_key and metadata_key != requested_key:
                raise ExtractionError("The retrieved source information does not match this episode. Speech recognition was not started") from exc
            audio_url = url
            if subtitle_login:
                # Bind the audio request to the video and part that returned
                # the flag, even if the original input was a short link.
                if not metadata or not metadata.url or not metadata_key or not metadata_key.startswith("bilibili-"):
                    raise ExtractionError("Could not confirm the part of this Bilibili video. Speech recognition was not started") from exc
                audio_url = metadata.url
            from .asr.pipeline import transcribe_video
            result = transcribe_video(audio_url, asr, cache_dir=asr_cache_dir or Path("library/.asr"),
                                      progress=progress, cookies_from_browser=cookies_from_browser,
                                      cookies_file=cookies_file)
            if metadata is not None and metadata.description:
                if not metadata_key or metadata_key != video_source_key(result.source.url or ""):
                    raise ExtractionError("The speech recognition result does not match the retrieved episode information. The description was not merged")
                # RSS descriptions can be more complete than the audio download
                # metadata. Do not replace ASR timestamps or other source fields.
                result = result.model_copy(update={"source": result.source.model_copy(update={
                    "description": metadata.description,
                    "description_format": metadata.description_format,
                })})
            return result
    parsed = urlsplit(text)
    if (cookies_from_browser is not None or cookies_file is not None) and (
        parsed.scheme != "https" or (parsed.hostname or "").lower() not in _YOUTUBE_DOMAINS
    ):
        raise UnsupportedSourceError("Cookie options apply only to YouTube HTTPS videos")
    if parsed.scheme in {"http", "https"}:
        if parsed.scheme != "https":
            raise UnsupportedSourceError("Only HTTPS links are supported")
        host = (parsed.hostname or "").lower()
        if host in APPLE_PODCAST_HOSTS:
            from .extractors.apple_podcasts import extract_apple_podcasts
            canonical = canonical_link(text)
            report(progress, "source", "Recognized an Apple Podcasts episode")
            return with_fallback(lambda: extract_apple_podcasts(canonical, progress=progress), canonical)
        if host in _BILIBILI_DOMAINS:
            report(progress, "source", "Recognized a Bilibili video")
            return with_fallback(lambda: extract_bilibili(text, progress=progress), text)
        if host in _YOUTUBE_DOMAINS:
            canonical = _canonical_youtube_url(text)
            report(progress, "source", "Recognized a single YouTube video; link normalized")
            auth_options = {}
            if cookies_from_browser is not None:
                auth_options["cookies_from_browser"] = cookies_from_browser
            if cookies_file is not None:
                auth_options["cookies_file"] = cookies_file
            return with_fallback(lambda: extract_youtube(canonical, progress=progress, **auth_options), canonical)
        raise UnsupportedSourceError("Currently supported: Bilibili, YouTube, and Apple Podcasts episode links, and local SRT/VTT/JSON files")
    if parsed.scheme and len(parsed.scheme) > 1:
        raise UnsupportedSourceError("Unsupported link protocol")
    path = Path(str(source)).expanduser()
    if not path.is_file():
        raise UnsupportedSourceError(f"File does not exist: {path}")
    report(progress, "source", f"Recognized a local subtitle file: {path.name}")
    return extract_local(path, progress=progress)
