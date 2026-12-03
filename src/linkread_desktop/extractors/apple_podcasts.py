"""Apple Podcasts episode metadata, public RSS transcripts and audio enclosures.

Apple IDs identify the selected episode; a matching RSS GUID identifies the
publisher's transcript. No title matching, latest-episode fallback, Apple login,
subscription APIs, or automatic ASR requests are used here.
"""
from dataclasses import dataclass
from html.parser import HTMLParser
from itertools import chain
import json
import math
import os
from pathlib import Path
from queue import Empty, Queue
import re
from threading import Thread
import time
from urllib.parse import urlencode, urlsplit
from xml.etree import ElementTree

import requests

from ..errors import ExtractionError, SubtitleUnavailableError
from ..fs_safe import set_private_mode
from ..models import SourceInfo, TranscriptDocument, TranscriptSegment
from ..parsers import parse_srt_vtt
from ..progress import report
from .podcast_audio import check_audio_source, is_hls_content_type, reject_hls_audio
from .podcast_http import chunks, get_bytes, public_response, public_url

_PODCAST = "https://podcastindex.org/namespace/1.0"
_ATOM = "http://www.w3.org/2005/Atom"
_ITUNES = "http://www.itunes.com/dtds/podcast-1.0.dtd"
_CONTENT = "http://purl.org/rss/1.0/modules/content/"
_TIMED_TYPES = {"text/vtt": 0, "application/x-subrip": 1, "application/srt": 1,
                "text/srt": 1, "application/json": 2}
_MAX_METADATA = 6 * 1024**2
_MAX_FEED = 12 * 1024**2
_MAX_TRANSCRIPT = 12 * 1024**2
_PREVIEW_SECONDS = 8.0


class _PageFormatError(ExtractionError):
    """A public page has changed shape; generation may try Apple's catalog API."""


class _VerifiedEmptyFeed(ExtractionError):
    """An identified, complete but empty feed cannot supply episode captions."""


@dataclass(frozen=True)
class AppleEpisode:
    source: SourceInfo
    show_id: str
    episode_id: str
    guid: str | None
    feed_url: str | None
    audio_url: str | None
    # Only the exact, freely playable Apple page may grant this provenance.
    # Catalog fallback data alone cannot authorize missing/empty-feed recovery.
    page_verified_free_audio: bool = False
    # Explicit null fields on the exact page are different from omitted fields
    # after a schema change. Neither flag alone grants permission to run ASR.
    page_declares_no_feed: bool = False
    page_declares_no_transcript: bool = False


def _string(value) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _description(value) -> str | None:
    # Keep publisher line breaks and markup; the renderer sanitizes HTML.
    return value if isinstance(value, str) and value.strip() else None


def _description_format(value: str | None) -> str | None:
    if value is None:
        return None
    return "html" if re.search(r"</?[a-zA-Z][^>]*>", value) else "text"


def _duration(value, *, multiplier=1) -> int | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0:
        return round(value * multiplier)
    return None


def _image(value) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.replace("{w}", "600").replace("{h}", "600").replace("{f}", "jpg")
    try:
        parsed = urlsplit(value)
        if (parsed.scheme != "https" or not (parsed.hostname or "").endswith(".mzstatic.com")
                or parsed.username is not None or parsed.password is not None or parsed.port is not None
                or "\\" in value or any(ord(c) < 33 for c in value)):
            return None
        return value
    except ValueError:
        return None


class _ServerData(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.inside = False
        self.parts: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag == "script" and dict(attrs).get("id") == "serialized-server-data":
            self.inside = True

    def handle_endtag(self, tag):
        if tag == "script":
            self.inside = False

    def handle_data(self, data):
        if self.inside:
            self.parts.append(data)


def _page_episode(content: bytes, *, show_id: str, episode_id: str, url: str) -> AppleEpisode:
    """Fallback for episodes outside Apple's latest-200 lookup window."""
    parser = _ServerData()
    try:
        parser.feed(content.decode("utf-8"))
        payload = json.loads("".join(parser.parts))
        pages = payload["data"]
        page = next(row["data"] for row in pages if
                    row.get("intent", {}).get("$kind") == "EpisodePageIntent"
                    and str(row["intent"].get("adamId")) == episode_id
                    and str(row["intent"].get("showAdamId")) == show_id)
        candidates = [entry.get("model", {}) for entry in page.get("headerButtonItems", [])]
        # Only the exact page's header is examined. Recommendations are ignored.
        model = next(row for row in candidates if str(row.get("id")) == episode_id
                     and str(row.get("showAdamId")) == show_id)
        if model.get("entitlementState") != "free":
            raise ExtractionError("This podcast episode requires a subscription or sign-in, so its public audio cannot be read")
        offer = model.get("playAction", {}).get("episodeOffer", {})
        show = offer.get("showOffer", {})
        if str(show.get("adamId")) != show_id or str(offer.get("contentId")) != episode_id:
            raise ValueError("mismatched episode offer")
        enclosures = model.get("mediaEnclosures", [])
        audio = next((row.get("streamUrl") for row in enclosures
                      if "audio" in row.get("mediaKinds", []) and row.get("streamUrl")), None)
        title = _string(model.get("title"))
        if not title or not audio:
            raise ValueError("no public audio episode")
        artwork = (model.get("episodeArtwork") or model.get("icon") or {}).get("template")
        description = _description(model.get("summary")) or _description(model.get("description"))
        source = SourceInfo(platform="apple_podcasts", title=title, url=url, video_id=episode_id,
                            author=_string(model.get("showTitle")) or _string(show.get("title")),
                            published_at=_string(model.get("releaseDate")),
                            duration_ms=_duration(model.get("duration"), multiplier=1000),
                            thumbnail_url=_image(artwork), description=description,
                            description_format=_description_format(description))
        return AppleEpisode(source, show_id, episode_id, _string(offer.get("guid")),
                            _string(show.get("feedUrl")), public_url(audio, resolve=False),
                            page_verified_free_audio=True,
                            page_declares_no_feed="feedUrl" in show and show["feedUrl"] is None,
                            page_declares_no_transcript=bool(enclosures) and all(
                                isinstance(row, dict) and "transcriptInfo" in row
                                and row["transcriptInfo"] is None for row in enclosures))
    except (ValueError, KeyError, TypeError, AttributeError, StopIteration) as exc:
        raise _PageFormatError("Could not confirm this episode on its Apple Podcasts page. Check the link or try again later") from exc


def _lookup_episode(url: str, *, session=None) -> AppleEpisode:
    """Catalog fallback for generation when a public episode page changes shape."""
    from ..links import apple_podcast_ids, canonical_link
    url = canonical_link(url)
    show_id, episode_id, country = apple_podcast_ids(url)
    client = session or requests.Session()
    lookup = "https://itunes.apple.com/lookup?" + urlencode({
        "id": show_id, "entity": "podcastEpisode", "limit": 200, "country": country,
    })
    content = get_bytes(client, lookup, max_bytes=_MAX_METADATA, accept="application/json")
    try:
        payload = json.loads(content)
        rows = payload["results"]
        if not isinstance(rows, list) or not isinstance(payload.get("resultCount"), int):
            raise ValueError
        shows = [row for row in rows if isinstance(row, dict) and row.get("kind") == "podcast"
                 and str(row.get("collectionId")) == show_id]
        episodes = [row for row in rows if isinstance(row, dict) and row.get("kind") == "podcast-episode"
                    and str(row.get("trackId")) == episode_id and str(row.get("collectionId")) == show_id]
        if len(episodes) > 1 or len(shows) > 1:
            raise ValueError
        if not episodes:
            raise ExtractionError("Could not confirm this episode in the Apple Podcasts catalog. Check the link or try again later")
        item = episodes[0]
        show = shows[0] if shows else {}
        title = _string(item.get("trackName"))
        audio = _string(item.get("episodeUrl"))
        if not title or not audio or item.get("episodeContentType") != "audio":
            raise ValueError
        description = _description(item.get("description"))
        source = SourceInfo(platform="apple_podcasts", title=title, url=url, video_id=episode_id,
                            author=_string(show.get("artistName")) or _string(item.get("collectionName")),
                            published_at=_string(item.get("releaseDate")),
                            duration_ms=_duration(item.get("trackTimeMillis")),
                            thumbnail_url=_image(item.get("artworkUrl600") or show.get("artworkUrl600")),
                            description=description, description_format=_description_format(description))
        return AppleEpisode(source, show_id, episode_id, _string(item.get("episodeGuid")),
                            _string(show.get("feedUrl")), public_url(audio, resolve=False))
    except (ValueError, KeyError, TypeError) as exc:
        raise ExtractionError("Apple Podcasts returned invalid episode information") from exc


def _direct_episode(url: str, *, session=None,
                    timeout: tuple[float, float] = (10, 30), max_seconds: float = 90) -> AppleEpisode:
    from ..links import apple_podcast_ids, canonical_link
    url = canonical_link(url)
    show_id, episode_id, _ = apple_podcast_ids(url)
    content = get_bytes(session or requests, url, max_bytes=_MAX_METADATA,
                        accept="text/html", timeout=timeout, max_seconds=max_seconds)
    return _page_episode(content, show_id=show_id, episode_id=episode_id, url=url)


def preview_episode(url: str, *, session=None) -> SourceInfo:
    """Read one exact episode page with a wall-clock budget, including DNS.

    requests' per-socket timeouts do not bound DNS or a trickling response. A
    daemon worker lets the short-lived preview sidecar return within its budget;
    the native process deadline is the final cleanup boundary. It never starts
    catalog, feed, subtitle, or media downloads after a preview timeout.
    """
    from ..links import canonical_link
    url = canonical_link(url)
    results: Queue[SourceInfo | Exception] = Queue(maxsize=1)

    def read_page():
        try:
            # A preview must return quickly; generation keeps the normal network
            # budget so a slow preview need not also prevent generating the article.
            results.put(_direct_episode(url, session=session, timeout=(3, 5),
                                        max_seconds=_PREVIEW_SECONDS).source)
        except Exception as exc:
            results.put(exc)

    worker = Thread(target=read_page, name="linkread-podcast-preview", daemon=True)
    worker.start()
    try:
        result = results.get(timeout=_PREVIEW_SECONDS)
    except Empty as exc:
        raise ExtractionError("The podcast preview timed out. Retry the preview or start generating directly") from exc
    if isinstance(result, Exception):
        raise result
    return result


def resolve_episode(url: str, *, session=None) -> AppleEpisode:
    """Resolve the selected page first; do not wait for 200 unrelated episodes."""
    try:
        return _direct_episode(url, session=session)
    except _PageFormatError:
        # A page schema change is distinct from an explicit subscription or
        # HTTP permission error; those propagate and never trigger this fallback.
        return _lookup_episode(url, session=session)


def _same_feed_url(declared: str | None, actual: str | None) -> bool:
    """Compare declared feed identity without discarding queries or paths."""
    try:
        expected = urlsplit(public_url(declared, resolve=False))
        candidate = urlsplit(public_url(actual, resolve=False))
    except ExtractionError:
        return False
    return (expected.netloc, expected.path, expected.query) == (
        candidate.netloc, candidate.path, candidate.query
    ) and (candidate.scheme == expected.scheme or (
        expected.scheme == "http" and candidate.scheme == "https"
    ))


def _check_empty_feed(root, episode: AppleEpisode) -> None:
    """Recover only the observed case: a complete feed has no episode items.

    Apple still identifies a free public audio enclosure for this exact episode.
    This is distinct from a failed fetch, a truncated/broken feed, an unmatched
    non-empty catalog, or an ambiguous identity; none of those permit this path.
    """
    channels = root.findall("channel")
    if root.get("version") != "2.0" or len(channels) != 1 or next(root.iter("item"), None) is not None:
        raise ExtractionError("The podcast RSS structure is incomplete, so this episode's subtitles cannot be confirmed")
    channel = channels[0]
    if not all(_string(channel.findtext(tag)) for tag in ("title", "link", "description")):
        raise ExtractionError("The podcast RSS channel information is incomplete, so this episode's subtitles cannot be confirmed")
    public_url(_string(channel.findtext("link")), resolve=False)
    # itunes:block controls Apple directory inclusion, not HTTP access. Exclude
    # it only from this new empty-directory recovery; ordinary matched feeds
    # retain their existing public-caption behavior.
    if (_string(channel.findtext(f"{{{_ITUNES}}}block")) or "").lower() == "yes":
        raise ExtractionError("This RSS currently lists no episodes and sets Apple's directory block flag; speech recognition was not switched on automatically")
    links = [row for row in channel.findall(f"{{{_ATOM}}}link") if row.get("rel") == "self"]
    if len(links) != 1 or not _same_feed_url(episode.feed_url, links[0].get("href")):
        raise ExtractionError("The podcast RSS source has changed, so this episode's subtitles cannot be confirmed")
    if _string(channel.findtext(f"{{{_ITUNES}}}new-feed-url")):
        raise ExtractionError("The publisher declared a new RSS address. Use the episode link from the updated show")
    if not episode.page_verified_free_audio or not episode.audio_url:
        raise ExtractionError("The show's RSS lists no episodes yet, and this episode's public audio could not be verified")
    raise _VerifiedEmptyFeed("The publisher's RSS currently lists no episodes, so this episode's subtitles cannot be read from the feed")


def _feed_item(content: bytes, episode: AppleEpisode):
    declarations = re.sub(rb"<!\[CDATA\[.*?\]\]>", b"", content.replace(b"\x00", b""), flags=re.S).lower()
    if b"<!doctype" in declarations or b"<!entity" in declarations:
        raise ExtractionError("The podcast RSS contains an unsupported XML declaration")
    try:
        root = ElementTree.fromstring(content)
    except (ElementTree.ParseError, RecursionError) as exc:
        raise ExtractionError("The podcast RSS content is invalid, so this episode's subtitles cannot be confirmed") from exc
    if root.tag != "rss" or root.find("channel") is None:
        raise ExtractionError("No valid podcast RSS feed was obtained")
    items = root.findall("./channel/item")
    if not items:
        _check_empty_feed(root, episode)
    if episode.guid:
        matches = [item for item in items if _string(item.findtext("guid")) == episode.guid]
    else:
        matches = [item for item in items if any(
            row.get("url") == episode.audio_url for row in item.findall("enclosure"))]
    if len(matches) != 1:
        raise ExtractionError("This episode could not be uniquely located in the public RSS; no other episode will be read instead")
    return root, matches[0]


def _rss_source_description(source: SourceInfo, item) -> SourceInfo:
    """Use only the already identity-matched item's original Shownotes."""
    for tag in (f"{{{_CONTENT}}}encoded", "description", f"{{{_ITUNES}}}summary"):
        element = item.find(tag)
        if element is None:
            continue
        value = (element.text or "") + "".join(
            ElementTree.tostring(child, encoding="unicode") for child in element
        )
        description = _description(value)
        if description:
            return source.model_copy(update={
                "description": description, "description_format": _description_format(description),
            })
    return source


def episode_shownotes(url: str, *, session=None) -> SourceInfo:
    """Explicit metadata-only refresh for an already archived exact episode.

    The current exact page normally contains the complete publisher summary.
    RSS is read only if that page omitted it, with the usual exact GUID checks;
    neither subtitles nor audio nor an AI/ASR service is contacted.
    """
    client = session or requests.Session()
    episode = resolve_episode(url, session=client)
    if episode.source.description or not episode.feed_url:
        return episode.source
    content = get_bytes(client, episode.feed_url, max_bytes=_MAX_FEED,
                        accept="application/rss+xml, application/xml, text/xml")
    try:
        _, item = _feed_item(content, episode)
    except _VerifiedEmptyFeed:
        return episode.source
    return _rss_source_description(episode.source, item)


def _json_transcript(content: bytes) -> list[TranscriptSegment]:
    try:
        payload = json.loads(content)
        rows = payload["segments"]
        if not isinstance(rows, list) or not rows:
            raise ValueError
        segments = []
        for row in rows:
            start, end = row["startTime"], row.get("endTime")
            if (any(not isinstance(value, (int, float)) or isinstance(value, bool)
                    or not math.isfinite(value) or value < 0
                    for value in (start,) + ((end,) if end is not None else ()))
                    or (end is not None and end < start)):
                raise ValueError
            body = _string(row.get("body"))
            if not body:
                continue
            segments.append(TranscriptSegment(start_ms=round(start * 1000),
                            end_ms=round(end * 1000) if end is not None else None, text=body))
        if not segments:
            raise ValueError
        return sorted(segments, key=lambda row: row.start_ms)
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        raise ExtractionError("The podcast JSON subtitles lack valid per-sentence text or timestamps") from exc


def _timed_transcript(content: bytes) -> list[TranscriptSegment]:
    """Require every non-metadata block to be a cue before using the shared parser.

    The generic import parser tolerates unrelated prose. For an advertised
    podcast transcript that would silently omit a damaged block and risk
    producing an incomplete article, so this extractor fails explicitly.
    """
    text = content.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n").strip()
    segments = []
    for index, block in enumerate(re.split(r"\n\s*\n", text)):
        lines = block.splitlines()
        if not lines:
            continue
        first = lines[0].strip()
        if index == 0 and (first == "WEBVTT" or first.startswith(("WEBVTT ", "WEBVTT\t"))):
            if any("-->" in line for line in lines):
                raise ExtractionError("The podcast VTT has no separator between the header and the cues, so it cannot be fully parsed")
            continue
        if (first in {"NOTE", "STYLE", "REGION"}
                or first.startswith(("NOTE ", "NOTE\t"))):
            continue
        position = next((i for i, line in enumerate(lines) if "-->" in line), -1)
        if position not in {0, 1} or any("-->" in line for line in lines[position + 1:]):
            raise ExtractionError("The podcast subtitles contain a segment with missing timestamps; no incomplete article was generated")
        cue = "\n".join(lines[position:])
        if not any(line.strip() for line in lines[position + 1:]):
            # Validate timestamp syntax via parse_srt_vtt by probing with placeholder, skipping only truly blank cues.
            try:
                parse_srt_vtt(cue)
            except SubtitleUnavailableError:
                parse_srt_vtt(cue + "\n.")
                continue
        segments.extend(parse_srt_vtt(cue))
    if not segments:
        raise ExtractionError("The public podcast subtitles contain no readable sentences")
    return sorted(segments, key=lambda segment: segment.start_ms)


def extract_apple_podcasts(url: str, *, session=None, progress=None) -> TranscriptDocument:
    client = session or requests.Session()
    report(progress, "metadata", "Fetching Apple Podcasts episode information")
    episode = resolve_episode(url, session=client)
    report(progress, "metadata_done", f"Fetched podcast: {episode.source.title}", source=episode.source)
    if not episode.feed_url:
        if (episode.page_verified_free_audio and episode.audio_url
                and episode.page_declares_no_feed and episode.page_declares_no_transcript):
            report(progress, "captions", "This episode has no public RSS feed. Checking its audio source")
            # Free playback can still use protected HLS. Identify that limit
            # before suggesting ASR; never pass a playlist off as an MP3 file.
            check_audio_source(episode.audio_url, session=client)
            raise SubtitleUnavailableError(
                "This episode has no public RSS feed or subtitles. Enable speech recognition in Settings to process its free audio",
                source=episode.source,
            )
        raise ExtractionError("The episode was recognized, but no readable public subtitle source could be confirmed. View the source or import existing subtitles")
    report(progress, "captions", "Checking the public subtitles published for this episode")
    content = get_bytes(client, episode.feed_url, max_bytes=_MAX_FEED,
                        accept="application/rss+xml, application/xml, text/xml")
    try:
        feed, item = _feed_item(content, episode)
    except _VerifiedEmptyFeed as exc:
        check_audio_source(episode.audio_url, session=client)
        report(progress, "captions", "The publisher's RSS feed lists no episodes, so this episode's subtitles cannot be read. The public audio of the matching Apple episode was verified")
        # The main dispatcher alone decides whether ASR is explicitly enabled.
        # Keep the selected Apple episode URL; do not select another feed item.
        raise SubtitleUnavailableError(
            "The publisher's RSS feed lists no episodes, so this episode's subtitles cannot be read. Enable speech recognition in Settings to process this episode",
            source=episode.source,
        ) from exc
    source = _rss_source_description(episode.source, item)
    resources = item.findall(f"{{{_PODCAST}}}transcript")
    feed_language = (item.findtext("language") or feed.findtext("./channel/language") or "").strip()
    publisher_language = feed_language.lower().split("-")[0]
    candidates = []
    for row in resources:
        kind = row.get("type", "").split(";", 1)[0].strip().lower()
        if kind in _TIMED_TYPES:
            if not row.get("url"):
                raise ExtractionError("The public subtitle URL for this episode is missing. Try again later")
            language = row.get("language", "").lower()
            preferred = publisher_language and language.split("-")[0] == publisher_language
            fallback = 0 if language.startswith("zh") else 1 if language.startswith("en") else 2
            candidates.append((not preferred, fallback, _TIMED_TYPES[kind], row, kind))
    if not candidates:
        check_audio_source(episode.audio_url, session=client)
        raise SubtitleUnavailableError("This podcast episode has no readable timestamped subtitles. Enable speech recognition in Settings", source=source)
    _, _, _, selected, kind = min(candidates, key=lambda row: row[:3])
    report(progress, "captions_done", "Public subtitles found for this episode")
    report(progress, "download", "Downloading podcast subtitles (no audio is downloaded)")
    content = get_bytes(client, selected.get("url"), max_bytes=_MAX_TRANSCRIPT, accept=kind)
    report(progress, "parse", "Parsing podcast subtitle text and timestamps")
    try:
        segments = _json_transcript(content) if kind == "application/json" else _timed_transcript(content)
    except (SubtitleUnavailableError, UnicodeError) as exc:
        # A declared subtitle that is broken/empty is not proof of its absence.
        raise ExtractionError("The public subtitle content for this episode is invalid. Try again; speech recognition was not started automatically") from exc
    report(progress, "parsed", f"Subtitles parsed: {len(segments)} segments")
    return TranscriptDocument(source=source, transcript_source="subtitle", segments=segments,
                              language=selected.get("language") or feed_language or None)


def download_episode_audio(url, folder: Path, config, *, progress=None, session=None):
    """Download the public publisher enclosure for the existing opt-in ASR flow."""
    from ..asr.bailian import MAX_AUDIO_BYTES
    from ..asr.config import AsrError
    from ..asr.segments import ffmpeg_binary
    client = session or requests.Session()
    episode = resolve_episode(url, session=client)
    if not episode.audio_url:
        raise AsrError("This episode has no downloadable public audio")
    check_audio_source(episode.audio_url, session=client)
    duration = episode.source.duration_ms
    if not duration or duration > config.max_minutes * 60_000:
        raise AsrError(f"The podcast duration is unknown or exceeds the {config.max_minutes}-minute transcription limit; nothing was downloaded or submitted for transcription")
    if config.chunk_minutes and duration > config.chunk_minutes * 60_000:
        ffmpeg_path = getattr(config, "ffmpeg_path", "")
        ffmpeg_binary(ffmpeg_path) if ffmpeg_path else ffmpeg_binary()
    limit = 2 * 1024**3 if config.chunk_minutes else MAX_AUDIO_BYTES
    # Never take a filename from a remote header or URL path.
    extension = Path(urlsplit(episode.audio_url).path).suffix.lower()
    if extension not in {".mp3", ".m4a", ".aac", ".wav", ".ogg", ".flac"}:
        extension = ".mp3"
    target = folder / ("audio" + extension)
    temporary = folder / ("audio" + extension + ".part")
    if folder.is_symlink() or target.is_symlink() or temporary.is_symlink():
        raise AsrError("The podcast audio cache cannot be a symbolic link")
    report(progress, "audio_download", "Downloading the public audio of this podcast episode")
    try:
        with public_response(client, episode.audio_url, accept="audio/*, application/octet-stream") as response:
            kind = response.headers.get("Content-Type", "").split(";", 1)[0].lower()
            if is_hls_content_type(kind):
                # Read only enough manifest text for an accurate explanation;
                # no media segments, keys or licenses are requested.
                manifest = b"".join(chunks(response, max_bytes=256 * 1024, max_seconds=8))
                reject_hls_audio(manifest)
            if kind and not (kind.startswith("audio/") or kind in {"application/octet-stream", "video/mp4"}):
                raise AsrError("The podcast audio source returned no usable audio file")
            stream = chunks(response, max_bytes=limit, max_seconds=1800)
            prefix = []
            prefix_size = 0
            for chunk in stream:
                prefix.append(chunk)
                prefix_size += len(chunk)
                if prefix_size >= 8192:
                    break
            first = b"".join(prefix)
            if first.lstrip(b"\xef\xbb\xbf \t\r\n").startswith(b"#EXTM3U"):
                reject_hls_audio(first)
            total = 0
            last = 0.0
            with temporary.open("wb") as output:
                set_private_mode(temporary)
                for chunk in chain(prefix, stream):
                    output.write(chunk)
                    total += len(chunk)
                    if time.monotonic() - last > 1:
                        report(progress, "audio_download", f"Downloading podcast audio: {total / 1048576:.1f} MB")
                        last = time.monotonic()
        os.replace(temporary, target)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise
    report(progress, "audio_download_done", "Podcast audio downloaded")
    return target, episode.source
