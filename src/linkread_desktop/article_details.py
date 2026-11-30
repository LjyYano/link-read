"""Small, atomic display overrides independent of archived source documents."""

import json
import os
from pathlib import Path
import stat
from urllib.parse import urlsplit

from .errors import LinkReadError
from .links import SHORT_HOSTS, canonical_link
from .storage import write_text


DETAILS_FILENAME = ".article-details.json"
MAX_DETAILS_BYTES = 64 * 1024


def detail_value(value: object, field: str) -> str | None:
    """Null explicitly restores the source title / generated category."""
    if value is None:
        return None
    label, limit = ("Title", 300) if field == "title" else ("Category", 80)
    if not isinstance(value, str):
        raise LinkReadError(f"{label} must be text")
    value = value.strip()
    if (field == "title" and not value) or len(value) > limit or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise LinkReadError(f"{label} must be a single line of at most {limit} characters" + (" and cannot be empty" if field == "title" else ""))
    return value


def linked_source_value(value: object) -> dict[str, str]:
    """Validate saved presentation metadata without contacting the source."""
    from .metadata import thumbnail_url

    if not isinstance(value, dict):
        raise LinkReadError("The linked source information is invalid")
    url, cover = value.get("url"), value.get("thumbnailUrl")
    title = detail_value(value.get("title"), "title")
    # The platform only decides the cover's shape; overlays saved before it existed have none.
    platform = value.get("platform")
    if ("platform" in value and (not isinstance(platform, str)
            or platform not in {"youtube", "bilibili", "apple_podcasts"})
            or not isinstance(url, str) or len(url) > 4096 or canonical_link(url) != url
            or urlsplit(url).hostname in SHORT_HOSTS or not title
            or not isinstance(cover, str) or len(cover) > 8192 or thumbnail_url(cover) != cover):
        raise LinkReadError("The linked source information is invalid")
    return {**value, "url": url, "title": title, "thumbnailUrl": cover}


def read_article_details(folder: Path) -> dict | None:
    """A corrupt or unsafe overlay is an error, never permission to replace it."""
    path = folder / DETAILS_FILENAME
    if not path.exists() and not path.is_symlink():
        return None
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_DETAILS_BYTES:
                raise ValueError("invalid metadata file")
            contents = stream.read(MAX_DETAILS_BYTES + 1)
        if len(contents) > MAX_DETAILS_BYTES:
            raise ValueError("metadata is too large")
        value = json.loads(contents.decode("utf-8-sig"))
        if (not isinstance(value, dict) or type(value.get("version")) is not int
                or value["version"] != 1 or not {"title", "category"} <= value.keys()):
            raise ValueError("invalid metadata")
        for field in ("title", "category"):
            value[field] = detail_value(value[field], field)
        if "linkedSource" in value:
            value["linkedSource"] = linked_source_value(value["linkedSource"])
        return value
    except (OSError, ValueError, RecursionError, LinkReadError) as exc:
        raise LinkReadError("Could not read the saved article details. Check .article-details.json in the library") from exc


def save_article_details(folder: Path, *, title: str | None, category: str | None,
                         linked_source: dict | None) -> None:
    """Caller holds the archive mutation lock; one rename publishes the overlay."""
    previous = read_article_details(folder) or {}
    value = {**previous, "version": 1, "title": detail_value(title, "title"),
             "category": detail_value(category, "category")}
    if linked_source is None:
        value.pop("linkedSource", None)
    else:
        value["linkedSource"] = linked_source_value(linked_source)
    try:
        contents = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
    except (ValueError, RecursionError) as exc:
        raise LinkReadError("The article details could not be saved. The existing data was kept") from exc
    if len(contents.encode("utf-8")) > MAX_DETAILS_BYTES:
        raise LinkReadError("The article details are too large and were not saved")
    write_text(folder / DETAILS_FILENAME, contents)
