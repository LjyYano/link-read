"""Portable bounded reads and exclusive locks for library files."""

from contextlib import contextmanager
import errno
import os
from pathlib import Path
import stat
import time


def is_regular_file(info: os.stat_result) -> bool:
    return stat.S_ISREG(info.st_mode) and not getattr(info, "st_reparse_tag", 0)


def _check_regular_path(path: Path) -> None:
    if path.is_symlink() or not is_regular_file(os.lstat(path)):
        raise OSError(errno.EINVAL, "Expected a regular file", path)


def open_regular_fd(path: Path) -> int:
    """Open a regular file for reading. The caller owns the descriptor."""
    if os.name == "nt":
        _check_regular_path(path)
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    elif hasattr(os, "O_NOFOLLOW"):
        flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
    else:
        _check_regular_path(path)
        flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0)
    descriptor = os.open(path, flags)
    try:
        if not is_regular_file(os.fstat(descriptor)):
            raise OSError(errno.EINVAL, "Expected a regular file", path)
        if os.name == "nt":
            _check_regular_path(path)
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def read_regular_file(path: Path, max_bytes: int) -> bytes:
    """Read a regular file without following links or exceeding the byte limit."""
    with os.fdopen(open_regular_fd(path), "rb") as stream:
        if os.fstat(stream.fileno()).st_size > max_bytes:
            raise ValueError("File exceeds its size limit")
        data = stream.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("File exceeds its size limit")
    return data


@contextmanager
def file_lock(lock_path: Path):
    """Hold an exclusive cross-process lock until the context exits."""
    if os.name != "nt":
        import fcntl

        descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX)
            yield
        finally:
            os.close(descriptor)
        return

    try:
        _check_regular_path(lock_path)
    except FileNotFoundError:
        pass

    import msvcrt

    descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_BINARY", 0), 0o600)
    try:
        _check_regular_path(lock_path)
        if not is_regular_file(os.fstat(descriptor)):
            raise OSError(errno.EINVAL, "Expected a regular lock file", lock_path)
        os.lseek(descriptor, 0, os.SEEK_SET)
        while True:
            try:
                msvcrt.locking(descriptor, msvcrt.LK_LOCK, 1)
                break
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EDEADLK):
                    raise
                time.sleep(0.05)
        try:
            # Windows permits locking past EOF. Initialize under the lock so
            # concurrent first openers cannot race to write the lock byte.
            if os.fstat(descriptor).st_size == 0:
                os.write(descriptor, b"\0")
            yield
        finally:
            os.lseek(descriptor, 0, os.SEEK_SET)
            msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
    finally:
        os.close(descriptor)


def set_private_mode(path: Path, mode: int = 0o600) -> None:
    """Set POSIX permissions. Windows files inherit their parent directory ACL."""
    if os.name != "nt":
        os.chmod(path, mode)
