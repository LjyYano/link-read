"""Manual reading flags, kept independently from generated article content."""

from contextlib import contextmanager
import json
from pathlib import Path

from .archive_manifest import published_article_marker
from .errors import LinkReadError
from .fs_safe import file_lock, read_regular_file
from .storage import write_text


STATE_FILENAME = ".reading-state.json"
USER_HIGHLIGHTS_FILENAME = ".user-highlights.json"
CHAT_FILENAME = ".article-chat.json"


def reading_state(folder: Path) -> dict[str, bool]:
    path = folder / STATE_FILENAME
    if path.is_symlink():
        raise LinkReadError("The reading state file is unavailable")
    try:
        value = json.loads(read_regular_file(path, 4096).decode("utf-8"))
        if (not isinstance(value, dict) or value.get("version") != 1
                or any(type(value.get(key)) is not bool for key in ("isRead", "isStarred"))):
            raise ValueError("invalid reading state")
        return {key: value[key] for key in ("isRead", "isStarred")}
    except FileNotFoundError:
        return {"isRead": False, "isStarred": False}
    except (OSError, ValueError) as exc:
        raise LinkReadError("Could not read the saved reading state. Check .reading-state.json in the library") from exc


@contextmanager
def archive_mutation(library: Path, *, lock_dir: Path | None = None):
    """Serialize state patches and the final archive replacement across sidecars."""
    root = lock_dir if lock_dir is not None else library
    if lock_dir is not None:
        if root.is_symlink():
            raise LinkReadError("The local cache folder is unavailable")
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with file_lock(root / ".article-state.lock"):
        yield


def save_reading_state(folder: Path, state: dict[str, bool]) -> None:
    path = folder / STATE_FILENAME
    if (folder.is_symlink() or not folder.is_dir() or path.is_symlink()
            or published_article_marker(folder) is None):
        raise LinkReadError("Could not find this generated article")
    if any(type(state.get(key)) is not bool for key in ("isRead", "isStarred")):
        raise LinkReadError("The reading state must be a boolean")
    write_text(path, json.dumps({"version": 1, **state}, separators=(",", ":")) + "\n")


def patch_reading_state(folder: Path, *, is_read: bool | None = None,
                        is_starred: bool | None = None,
                        lock_dir: Path | None = None) -> dict[str, bool]:
    if is_read is None and is_starred is None:
        raise LinkReadError("Choose the reading state to update")
    with archive_mutation(folder.parent, lock_dir=lock_dir):
        state = reading_state(folder)
        for key, value in (("isRead", is_read), ("isStarred", is_starred)):
            if value is not None:
                if type(value) is not bool:
                    raise LinkReadError("The reading state must be a boolean")
                state[key] = value
        save_reading_state(folder, state)
    return state
