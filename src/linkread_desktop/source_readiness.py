"""Explicit source checks, separate from fast metadata previews.

Use the same exact-episode caption rules as generation, with ASR disabled. A
successful check verifies captions, not future AI availability. No result here
grants permission to transcribe, and no temporary media/archive is written.
"""
from pathlib import Path
from queue import Empty, Queue
from threading import Thread
import time

from .errors import LinkReadError, SubtitleLoginRequiredError, SubtitleUnavailableError, error_details
from .links import canonical_link
from .pipeline import extract, video_source_key

CHECK_SECONDS = 30.0
_BLOCKED_CODES = frozenset({"protected_media", "unsupported_audio_stream"})


def _check(source: str, *, cookies_from_browser: str | None = None, cookies_file: Path | None = None) -> dict:
    auth = {}
    if (video_source_key(source) or "").startswith("youtube-"):
        if cookies_from_browser is not None:
            auth["cookies_from_browser"] = cookies_from_browser
        if cookies_file is not None:
            auth["cookies_file"] = cookies_file
    try:
        # Explicit None is intentional: this path must never submit paid ASR,
        # read credentials, or switch to downloading audio when captions lack.
        extract(source, asr=None, **auth)
    except SubtitleUnavailableError:
        return {"status": "needs_asr", "code": "subtitles_unavailable",
                "message": "No readable public subtitles were found; speech recognition can be enabled. Audio availability is still checked during generation, and this check downloaded no audio."}
    except SubtitleLoginRequiredError:
        return {"status": "needs_asr", "code": "subtitle_login_required",
                "message": "Bilibili requires sign-in to view subtitles. Generation can transcribe publicly accessible audio."}
    except LinkReadError as exc:
        failure = error_details(exc)
        return {"status": "blocked" if failure["code"] in _BLOCKED_CODES else "unknown",
                "code": failure["code"], "message": failure["message"]}
    return {"status": "captions", "code": "public_captions",
            "message": "Public subtitles for this content were read and verified. You can start generating."}


def check_source(
    source: str, *, timeout: float = CHECK_SECONDS,
    cookies_from_browser: str | None = None, cookies_file: Path | None = None,
) -> dict:
    """Bound DNS, extractors and trickling responses with one wall-clock budget.

    The desktop runs this in a dedicated sidecar with its own process-group
    deadline. The daemon worker lets the short-lived sidecar exit on timeout;
    the native deadline also cleans up a frozen bootloader and its children.
    """
    source = canonical_link(source)
    results: Queue[dict | Exception] = Queue(maxsize=1)

    def run():
        try:
            results.put(_check(source, cookies_from_browser=cookies_from_browser, cookies_file=cookies_file))
        except Exception as exc:
            results.put(exc)

    Thread(target=run, name="linkread-source-check", daemon=True).start()
    try:
        result = results.get(timeout=timeout)
    except Empty:
        result = {"status": "unknown", "code": "source_check_timeout",
                  "message": "The source check timed out and availability is unconfirmed. Check again or view the source."}
    if isinstance(result, Exception):
        # Extractors normally provide a safe LinkReadError. Unknown exceptions
        # must not leak remote bodies, signed media URLs or dependency output.
        result = {"status": "unknown", "code": "source_check_failed",
                  "message": "The source check could not be completed right now. Check again or view the source."}
    return {**result, "source": source, "checkedAt": int(time.time() * 1000)}
