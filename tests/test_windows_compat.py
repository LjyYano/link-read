import ast
import errno
import json
import os
from pathlib import Path, PureWindowsPath
import stat
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest

from linkread_desktop import desktop, fs_safe, storage
from linkread_desktop.ai import agent_cli, provider
from linkread_desktop.renderers.site import _slug
from linkread_desktop.workspace import _folder_title


class WindowsOS:
    """Simulate platform-specific branches without changing pathlib or pytest."""

    name = "nt"

    def __getattr__(self, name):
        if name in {"O_NOFOLLOW", "O_NONBLOCK", "killpg", "pread"}:
            raise AttributeError(name)
        return getattr(os, name)


@pytest.fixture
def windows(monkeypatch):
    for module in (fs_safe, storage, provider, agent_cli, desktop):
        monkeypatch.setattr(module, "os", WindowsOS())
    monkeypatch.setattr(subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)
    monkeypatch.setattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200, raising=False)


@pytest.mark.skipif(os.name == "nt", reason="exercises real POSIX descriptors and flock")
def test_posix_regular_file_and_exclusive_lock(tmp_path):
    import fcntl

    path = tmp_path / "regular"
    path.write_bytes(b"a\r\nb")
    assert fs_safe.read_regular_file(path, 4) == b"a\r\nb"
    with pytest.raises(ValueError):
        fs_safe.read_regular_file(path, 3)

    link = tmp_path / "link"
    link.symlink_to(path)
    with pytest.raises(OSError):
        fs_safe.read_regular_file(link, 4)
    with pytest.raises(OSError), fs_safe.file_lock(link):
        pytest.fail("a symbolic link cannot be used as a lock")

    fifo = tmp_path / "fifo"
    os.mkfifo(fifo)
    with pytest.raises(OSError):
        fs_safe.read_regular_file(fifo, 4)

    lock = tmp_path / "lock"
    with fs_safe.file_lock(lock), lock.open("rb") as competitor:
        assert stat.S_IMODE(lock.stat().st_mode) == 0o600
        with pytest.raises(BlockingIOError):
            fcntl.flock(competitor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    with lock.open("rb") as competitor:
        fcntl.flock(competitor, fcntl.LOCK_EX | fcntl.LOCK_NB)


def test_windows_regular_file_checks_size_type_and_reparse_tag(windows, monkeypatch, tmp_path):
    path = tmp_path / "article.json"
    contents = b"\x1a\r\n" + "字幕".encode("utf-8")
    path.write_bytes(contents)
    assert fs_safe.read_regular_file(path, len(contents)) == contents
    with pytest.raises(ValueError):
        fs_safe.read_regular_file(path, len(contents) - 1)
    with pytest.raises(OSError):
        fs_safe.open_regular_fd(tmp_path)

    def reparse(_path):
        return SimpleNamespace(st_mode=stat.S_IFREG, st_reparse_tag=0xA0000003)

    monkeypatch.setattr(fs_safe.os, "lstat", reparse)
    with pytest.raises(OSError, match="Expected a regular file"):
        fs_safe.open_regular_fd(path)
    with pytest.raises(OSError, match="Expected a regular file"), fs_safe.file_lock(path):
        pytest.fail("a reparse point cannot be used as a lock")


def test_bounded_read_rejects_growth_after_fstat(windows, monkeypatch, tmp_path):
    path = tmp_path / "growing"
    path.write_bytes(b"too long")
    monkeypatch.setattr(fs_safe.os, "fstat", lambda fd: SimpleNamespace(st_mode=stat.S_IFREG, st_size=3))
    with pytest.raises(ValueError, match="size limit"):
        fs_safe.read_regular_file(path, 3)


def test_windows_lock_retries_contention_and_unlocks_on_error(windows, monkeypatch, tmp_path):
    lock_path = tmp_path / ".lock"
    operations = []
    delays = []

    def locking(fd, action, length):
        assert os.lseek(fd, 0, os.SEEK_CUR) == 0
        operations.append((action, length))
        if len(operations) in (1, 2):
            error = errno.EACCES if len(operations) == 1 else errno.EDEADLK
            raise OSError(error, "lock already held")

    monkeypatch.setitem(sys.modules, "msvcrt", SimpleNamespace(LK_LOCK=1, LK_UNLCK=0, locking=locking))
    monkeypatch.setattr(fs_safe, "time", SimpleNamespace(sleep=delays.append))
    with pytest.raises(RuntimeError, match="abort write"), fs_safe.file_lock(lock_path):
        assert lock_path.read_bytes() == b"\0"
        raise RuntimeError("abort write")
    assert operations == [(1, 1), (1, 1), (1, 1), (0, 1)]
    assert delays == [0.05, 0.05]


def test_windows_chmod_is_a_noop(windows, monkeypatch, tmp_path):
    monkeypatch.setattr(fs_safe.os, "chmod", lambda *args: pytest.fail("Windows inherits ACLs"))
    fs_safe.set_private_mode(tmp_path, 0o700)


@pytest.mark.parametrize("sibling_node", [True, False])
def test_windows_npm_shim_preserves_complex_arguments(windows, monkeypatch, tmp_path, sibling_node):
    bin_dir = tmp_path / "npm tools"
    script = bin_dir / "node_modules" / "@vendor" / "cli" / "bin.mjs"
    script.parent.mkdir(parents=True)
    script.touch()
    shim = bin_dir / "claude.CMD"
    shim.write_bytes(
        rb'IF EXIST "%dp0%\node.exe" (' b"\r\n"
        rb'  SET "_prog=%dp0%\node.exe"' b"\r\n"
        rb') ELSE (' b"\r\n"
        rb'  SET "_prog=node"' b"\r\n"
        rb')' b"\r\n"
        rb'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & '
        rb'set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\node_modules\@vendor\cli\bin.mjs" %*' b"\r\n"
    )
    node = bin_dir / "node.exe" if sibling_node else tmp_path / "node.exe"
    node.touch()
    monkeypatch.setattr(provider.shutil, "which", {"claude": str(shim), "node.exe": str(node)}.get)
    schema = json.dumps({"description": '中 " & | ^ %PATH%\n'}, ensure_ascii=False)
    args = ["--json-schema", schema, "--tools", ""]
    expected = [str(node), str(script.resolve()), *args]
    assert provider.resolve_cli_command("claude", args) == expected

    def run(command, **kwargs):
        assert command == expected
        assert kwargs["input"] == "原文 & echo %PATH%"
        assert kwargs["creationflags"] == subprocess.CREATE_NO_WINDOW
        assert kwargs.get("shell", False) is False
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(provider.subprocess, "run", run)
    provider._process(["claude", *args], "原文 & echo %PATH%", cwd=str(tmp_path), timeout_seconds=5)


def test_windows_custom_batch_launcher_uses_cmd_without_shell(windows, monkeypatch, tmp_path):
    monkeypatch.delenv("COMSPEC", raising=False)
    tools = tmp_path / "cli tools"
    tools.mkdir()
    shim = tools / "custom.bat"
    shim.write_text("@mytool.exe %*\n", encoding="utf-8")
    args = ["--model", "model name", ""]
    assert provider.resolve_cli_command(str(shim), args) == ["cmd.exe", "/d", "/c", str(shim), *args]
    assert provider._cli_process_command(str(shim), args) == (
        f'cmd.exe /d /v:off /s /c ""{shim}" --model "model name" """'
    )
    for arg in ['a"b', "a&b", "a|b", "a^b", "%PATH%", "a\nb"]:
        with pytest.raises(provider.ProviderError):
            provider.resolve_cli_command(str(shim), [arg])


@pytest.mark.parametrize("taskkill_times_out", [False, True])
def test_windows_agent_spawn_and_process_tree_cleanup(windows, monkeypatch, tmp_path, taskkill_times_out):
    monkeypatch.delenv("SystemRoot", raising=False)
    events = []
    call = agent_cli.CliCall(tmp_path, str(tmp_path / "agy.exe"), "", None, None, None, 3)

    class Process:
        pid = 4789
        returncode = 0

        def wait(self, timeout=None):
            return self.returncode

        def kill(self):
            events.append("killed")

    def popen(command, **kwargs):
        assert command == [call.executable, "--output-format", "stream-json"]
        assert kwargs["creationflags"] == subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
        assert "start_new_session" not in kwargs
        assert kwargs["stdin"].read() == "问题".encode("utf-8")
        kwargs["stderr"].write("诊断".encode("utf-8"))
        kwargs["stderr"].flush()
        events.append("started")
        return Process()

    def run(command, **kwargs):
        assert command == ["taskkill.exe", "/F", "/T", "/PID", "4789"]
        assert kwargs["creationflags"] == subprocess.CREATE_NO_WINDOW
        assert kwargs["timeout"] == 5 and kwargs["check"] is False
        events.append("taskkill")
        if taskkill_times_out:
            raise subprocess.TimeoutExpired(command, 5)
        return subprocess.CompletedProcess(command, 1)

    monkeypatch.setattr(agent_cli.subprocess, "Popen", popen)
    monkeypatch.setattr(agent_cli.subprocess, "run", run)
    result = agent_cli._run(call, agent_cli.ANTIGRAVITY, ["--output-format", "stream-json"], "问题",
                            time.monotonic() + 3)
    assert result == 0
    assert call.stderr_tail == "诊断"
    assert events == ["started", "taskkill", "killed"]


def test_windows_sidecar_registers_term_and_break(windows, monkeypatch):
    handlers = []
    monkeypatch.setattr(desktop.signal, "SIGBREAK", 21, raising=False)
    monkeypatch.setattr(desktop.signal, "signal", lambda number, handler: handlers.append((number, handler)))
    desktop._register_shutdown_handler(agent_cli.stop_agent_processes)
    assert handlers == [
        (desktop.signal.SIGTERM, agent_cli.stop_agent_processes),
        (desktop.signal.SIGBREAK, agent_cli.stop_agent_processes),
    ]


@pytest.mark.parametrize(("title", "expected"), [
    ('草稿<>:"/\\|?*\x00\x1f 测试. ', "草稿 测试"),
    ("CON", "_CON"),
    ("nul.txt", "_nul.txt"),
    ("com1. ", "_com1"),
    ("LPT9 .txt", "_LPT9 .txt"),
    ("CONIN$.json", "_CONIN$.json"),
    ("COM10", "COM10"),
    ("有效标题. 修订", "有效标题. 修订"),
])
def test_archive_folder_title_is_portable(title, expected):
    actual = _folder_title(title)
    assert actual == expected
    assert not PureWindowsPath(actual).is_reserved()


def test_site_slug_produces_portable_folder_names():
    for filename in ("CON.json", "NUL.json", "COM1.json", "文档. .json"):
        slug = _slug(Path(filename))
        assert not PureWindowsPath(slug).is_reserved()
        assert not slug.endswith((".", " "))


def test_windows_atomic_publish_keeps_utf8_and_retries_permission_errors(windows, monkeypatch, tmp_path):
    target = tmp_path / "article.json"
    target.write_bytes(b"old")
    attempts = []
    delays = []
    replace = Path.replace

    def temporarily_locked(path, destination):
        attempts.append(path)
        assert target.read_bytes() == b"old"
        if len(attempts) <= 3:
            raise PermissionError("file briefly locked")
        return replace(path, destination)

    monkeypatch.setattr(Path, "replace", temporarily_locked)
    monkeypatch.setattr(storage, "time", SimpleNamespace(sleep=delays.append))
    storage.write_text(target, "原文\n")
    assert len(set(attempts)) == 1
    assert delays == [0.05] * 3
    assert target.read_bytes() == "原文\n".encode("utf-8")
    assert list(tmp_path.iterdir()) == [target]


def test_platform_specific_calls_are_isolated_and_text_io_has_explicit_encoding():
    root = Path(fs_safe.__file__).parent
    guarded_modules = {
        "fcntl": "fs_safe.py",
        "msvcrt": "fs_safe.py",
        "O_NOFOLLOW": "fs_safe.py",
        "O_NONBLOCK": "fs_safe.py",
        "killpg": "ai/agent_cli.py",
    }
    for file in root.rglob("*.py"):
        relative = file.relative_to(root).as_posix()
        for node in ast.walk(ast.parse(file.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name in guarded_modules:
                        assert relative == guarded_modules[alias.name]
            if isinstance(node, ast.Attribute) and node.attr in guarded_modules:
                assert relative == guarded_modules[node.attr]
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                if node.func.attr in {"read_text", "write_text"}:
                    assert any(
                        kw.arg == "encoding" and isinstance(kw.value, ast.Constant)
                        and kw.value.value in {"utf-8", "utf-8-sig"}
                        for kw in node.keywords
                    ), f"{relative}:{node.lineno} needs an explicit UTF-8 encoding"
