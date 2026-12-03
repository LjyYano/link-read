"""Run local AI CLIs as non-interactive generation and chat providers."""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import re
from queue import Empty, SimpleQueue
import shutil
import signal
import stat
import subprocess
from tempfile import TemporaryDirectory, TemporaryFile
from threading import Condition, RLock, Thread
import time
from typing import TypeVar
from uuid import uuid4

from .provider import (
    ChatCapability, ProviderError, _cli_process_command, _failure, _subprocess_env,
    _validated_cli_model, _validated_effort, schema_system_prompt, windows_no_window_kwargs,
)
from .tools import tool


_MAX_OUTPUT = 8 * 1024 * 1024
_DIAGNOSTIC_BYTES = 4096
_active_processes: dict[int, subprocess.Popen] = {}
_groups_lock = RLock()
_workspace_cleanup = Condition(_groups_lock)
_active_workspaces = 0
_stopping = False


def _kill_group(process: subprocess.Popen) -> None:
    if os.name == "nt":
        system_root = os.environ.get("SystemRoot")
        taskkill = os.path.join(system_root, "System32", "taskkill.exe") if system_root else "taskkill.exe"
        try:
            subprocess.run(
                [taskkill, "/F", "/T", "/PID", str(process.pid)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=5, check=False, **windows_no_window_kwargs(),
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
        try:
            process.kill()
        except ProcessLookupError:
            pass
        return
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def stop_agent_processes(*_signal_args: object, wait_timeout: float = 0) -> None:
    """Forward sidecar shutdown to the separate CLI process groups."""
    global _stopping
    _stopping = True
    with _workspace_cleanup:
        for process in _active_processes.values():
            _kill_group(process)
        if wait_timeout:
            _workspace_cleanup.wait_for(lambda: _active_workspaces == 0, timeout=wait_timeout)


@contextmanager
def _private_workspace(name: str) -> Iterator[Path]:
    global _active_workspaces
    with _workspace_cleanup:
        if _stopping:
            raise _cancelled()
        _active_workspaces += 1
    try:
        with TemporaryDirectory(prefix=f"linkread-{name}-") as directory:
            yield Path(directory).resolve()
    finally:
        with _workspace_cleanup:
            _active_workspaces -= 1
            _workspace_cleanup.notify_all()


@dataclass
class CliCall:
    work: Path
    executable: str
    prompt: str
    schema_file: Path | None
    model: str | None
    effort: str | None
    timeout_seconds: int
    capability: ChatCapability = "article"
    stdout: str = ""
    stderr_tail: str = ""
    child_env: dict[str, str] = field(default_factory=dict)
    started_at: float = 0
    session_id: str = ""
    streaming: bool = False


Failure = tuple[tuple[str, ...], str, str]
_Result = TypeVar("_Result")


@dataclass(frozen=True)
class CliSpec:
    tool_id: str
    build: Callable[[CliCall], list[str]]
    parse: Callable[[CliCall], dict]
    parse_chat: Callable[[CliCall], str]
    stdin: Callable[[CliCall], str] = lambda call: call.prompt
    env: Callable[[CliCall], dict[str, str]] = lambda call: {}
    env_remove: tuple[str, ...] = ()
    failures: tuple[Failure, ...] = ()
    cleanup: Callable[[CliCall], None] | None = None

    @property
    def label(self) -> str:
        return tool(self.tool_id).name


def _cancelled() -> ProviderError:
    return ProviderError("Generation was cancelled", code="cancelled", retryable=False)


def _invalid(label: str) -> ProviderError:
    return ProviderError(f"The {label} CLI did not return valid JSON; check the CLI version and model output", code="model_output_invalid")


def _tool_executed(label: str) -> ProviderError:
    return ProviderError(f"The {label} CLI made tool calls; this result was discarded", code="model_output_invalid", retryable=False)


def json_from_text(text: str, label: str) -> dict:
    text = text.strip()
    fence = re.fullmatch(r"```(?:json)?[ \t]*\r?\n(.*?)\r?\n```", text, re.IGNORECASE | re.DOTALL)
    try:
        result = json.loads(fence[1] if fence else text)
    except (ValueError, RecursionError):
        raise _invalid(label) from None
    if not isinstance(result, dict):
        raise _invalid(label)
    return result


def _events(call: CliCall, label: str) -> Iterator[dict]:
    for line in call.stdout.split("\n"):
        if line.strip():
            yield json_from_text(line, label)


def _known_failure(spec: CliSpec, *diagnostics: str) -> ProviderError | None:
    diagnostic = "\n".join(diagnostics).casefold()
    for keywords, message, code in spec.failures:
        if any(word in diagnostic for word in keywords):
            action = "setup" if code == "authentication_missing" else "settings"
            retryable = code == "rate_or_quota_limited"
            return ProviderError(message, code=code, retryable=retryable, action="retry" if retryable else action)
    return None


def _diagnostic(file) -> str:
    size = os.fstat(file.fileno()).st_size
    file.seek(max(0, size - _DIAGNOSTIC_BYTES))
    return file.read(_DIAGNOSTIC_BYTES).decode("utf-8", "replace")


def stream_cli_process(
    command: list[str], prompt: str, *, cwd: Path, env: dict[str, str],
    deadline: float, timeout_error: Callable[[], ProviderError],
    on_line: Callable[[str], None],
) -> subprocess.CompletedProcess[str]:
    """Consume real stdout lines while keeping timeouts and process cleanup on the caller thread."""
    executable, *args = command
    lines: SimpleQueue[bytes | None] = SimpleQueue()
    with TemporaryFile(dir=cwd) as stdin, TemporaryFile(dir=cwd) as stderr:
        stdin.write(prompt.encode("utf-8"))
        stdin.seek(0)
        spawn_kwargs = windows_no_window_kwargs()
        if os.name == "nt":
            spawn_kwargs["creationflags"] |= subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            spawn_kwargs["start_new_session"] = True
        with _groups_lock:
            if _stopping:
                raise _cancelled()
            process = subprocess.Popen(
                _cli_process_command(executable, args), cwd=cwd, env=env,
                stdin=stdin, stdout=subprocess.PIPE, stderr=stderr, **spawn_kwargs,
            )
            _active_processes[process.pid] = process
        assert process.stdout is not None

        def read_lines() -> None:
            with process.stdout as stdout:
                total = 0
                try:
                    while line := stdout.readline(_MAX_OUTPUT + 1):
                        lines.put(line)
                        total += len(line)
                        if total > _MAX_OUTPUT:
                            break
                finally:
                    lines.put(None)

        reader = Thread(target=read_lines, name="linkread-cli-stdout", daemon=True)
        try:
            reader.start()
            output = []
            total = 0
            while not _stopping:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise timeout_error()
                try:
                    line = lines.get(timeout=min(0.1, remaining))
                except Empty:
                    continue
                if line is None:
                    try:
                        process.wait(timeout=max(0, deadline - time.monotonic()))
                    except subprocess.TimeoutExpired:
                        raise timeout_error() from None
                    if _stopping:
                        break
                    return subprocess.CompletedProcess(command, process.returncode, "".join(output), _diagnostic(stderr))
                total += len(line)
                if total > _MAX_OUTPUT:
                    raise _invalid(executable)
                decoded = line.decode("utf-8", "replace")
                output.append(decoded)
                on_line(decoded)
            raise _cancelled()
        finally:
            with _groups_lock:
                try:
                    _kill_group(process)
                finally:
                    _active_processes.pop(process.pid, None)
            process.wait()


def _run(
    call: CliCall, spec: CliSpec, args: list[str], prompt: str, deadline: float,
) -> int:
    # Anonymous, private streams avoid pipe deadlocks and never surface raw CLI output.
    with TemporaryFile(dir=call.work) as stdin, TemporaryFile(dir=call.work) as stdout, TemporaryFile(dir=call.work) as stderr:
        stdin.write(prompt.encode("utf-8"))
        stdin.seek(0)
        with _groups_lock:
            if _stopping:
                raise _cancelled()
            if os.name == "nt":
                spawn_kwargs = windows_no_window_kwargs()
                spawn_kwargs["creationflags"] |= subprocess.CREATE_NEW_PROCESS_GROUP
            else:
                spawn_kwargs = {"start_new_session": True}
            try:
                process = subprocess.Popen(
                    _cli_process_command(call.executable, args), cwd=call.work, env=call.child_env,
                    stdin=stdin, stdout=stdout, stderr=stderr, **spawn_kwargs,
                )
            except OSError:
                raise ProviderError(f"Could not start {spec.label}. Check the program path", code="provider_start_failed",
                                    retryable=False, action="setup") from None
            _active_processes[process.pid] = process
        try:
            while not _stopping:
                if time.monotonic() >= deadline:
                    raise ProviderError(f"The {spec.label} call exceeded {call.timeout_seconds} seconds", code="model_timeout")
                if os.fstat(stdout.fileno()).st_size > _MAX_OUTPUT:
                    raise _invalid(spec.label)
                try:
                    process.wait(timeout=min(0.1, max(0, deadline - time.monotonic())))
                    break
                except subprocess.TimeoutExpired:
                    pass
            if _stopping:
                raise _cancelled()
        finally:
            # Clean up the process tree before reading its output.
            with _groups_lock:
                try:
                    _kill_group(process)
                finally:
                    _active_processes.pop(process.pid, None)
            process.wait()
            stdout.seek(0)
            output = stdout.read(_MAX_OUTPUT + 1)
            call.stdout = output.decode("utf-8", "replace") if len(output) <= _MAX_OUTPUT else ""
            call.stderr_tail = _diagnostic(stderr)
        return process.returncode


class AgentCliProvider:
    supports_reasoning_effort = False
    supports_cancel = False

    def __init__(self, spec: CliSpec, *, model: str | None = None, executable: str | None = None,
                 reasoning_effort: str | None = None):
        self.spec = spec
        self.name = spec.tool_id
        info = tool(self.name)
        self.model = _validated_cli_model(model)
        self.executable = executable or info.executables[0]
        self.reasoning_effort = _validated_effort(reasoning_effort, frozenset(info.efforts))

    def generate(self, prompt: str, schema: dict, *, timeout_seconds: int) -> dict:
        return self._invoke(prompt, schema, self.spec.parse, timeout_seconds=timeout_seconds, capability="article")

    def chat(self, prompt: str, *, timeout_seconds: int, capability: ChatCapability = "article") -> str:
        return self._invoke(prompt, None, self.spec.parse_chat, timeout_seconds=timeout_seconds, capability=capability)

    def chat_stream(self, prompt: str, *, timeout_seconds: int, on_delta: Callable[[str], None],
                    capability: ChatCapability = "article") -> str:
        return self._invoke(prompt, None, self.spec.parse_chat, timeout_seconds=timeout_seconds,
                            capability=capability, on_delta=on_delta)

    def _invoke(self, prompt: str, schema: dict | None, parse: Callable[[CliCall], _Result], *,
                timeout_seconds: int, capability: ChatCapability,
                on_delta: Callable[[str], None] | None = None) -> _Result:
        spec = self.spec
        executable = shutil.which(self.executable)
        if not executable:
            raise ProviderError(f"Could not find {spec.label}. Install {spec.label} and sign in",
                                code="dependency_missing", retryable=False, action="setup")
        with _private_workspace(self.name) as work:
            schema_file = None
            if schema is not None:
                schema_file = work / "schema.json"
                schema_file.write_text(json.dumps(schema, ensure_ascii=False), encoding="utf-8")
                prompt = f"{schema_system_prompt(prompt, schema)}\n\n{prompt}"
            call = CliCall(work, os.path.abspath(executable), prompt, schema_file, self.model,
                           self.reasoning_effort, timeout_seconds, capability, streaming=on_delta is not None)
            env = _subprocess_env(keep_anthropic=False)
            for key in tuple(env):
                if capability == "cli_tools" and key == "COPILOT_SKILLS_DIRS":
                    continue
                if key.startswith("ANTHROPIC_") or key in spec.env_remove:
                    del env[key]
            call.child_env = {**env, **spec.env(call)}
            deadline = time.monotonic() + timeout_seconds
            try:
                args = spec.build(call)
                payload = spec.stdin(call)
                call.started_at = time.time()
                if on_delta is None:
                    status = _run(call, spec, args, payload, deadline)
                else:
                    def on_line(line: str) -> None:
                        if line.strip():
                            event = json_from_text(line, spec.label)
                            chunk = _assistant_delta(call, event)
                            if chunk:
                                on_delta(chunk)

                    try:
                        process = stream_cli_process(
                            [call.executable, *args], payload, cwd=work, env=call.child_env, deadline=deadline,
                            timeout_error=lambda: ProviderError(
                                f"The {spec.label} call exceeded {call.timeout_seconds} seconds", code="model_timeout"),
                            on_line=on_line,
                        )
                    except OSError:
                        raise ProviderError(f"Could not start {spec.label}. Check the program path", code="provider_start_failed",
                                            retryable=False, action="setup") from None
                    call.stdout, call.stderr_tail = process.stdout, process.stderr
                    status = process.returncode
                if status:
                    error = _known_failure(spec, call.stderr_tail)
                    if error:
                        raise error
                    raise _failure(spec.label, subprocess.CompletedProcess([], status))
                return parse(call)
            finally:
                if spec.cleanup:
                    try:
                        spec.cleanup(call)
                    except (ProviderError, OSError, ValueError):
                        pass


def _assistant_delta(call: CliCall, event: dict) -> str | None:
    chunk = None
    if event.get("event") == "step_update":
        step = event.get("step_update", event)
        if not isinstance(step, dict):
            raise _invalid("Antigravity")
        if call.capability == "article" and step.get("step_type") == "tool" and step.get("state") == "DONE":
            raise _tool_executed("Antigravity")
        if step.get("step_type") == "agent_response":
            chunk = step.get("text_delta")
    elif event.get("type") == "tool.execution_complete" and call.capability == "article":
        raise _tool_executed("GitHub Copilot")
    elif event.get("type") == "assistant.message_delta":
        data = event.get("data")
        if isinstance(data, dict):
            chunk = data.get("deltaContent")
    return chunk if isinstance(chunk, str) else None


def _antigravity_args(call: CliCall) -> list[str]:
    settings = {
        "agentMode": "",
        "toolPermission": "strict",
        "allowNonWorkspaceAccess": False,
        "permissions": {
            "deny": ["read_file(*)", "write_file(*)", "command(*)", "unsandboxed(*)",
                     "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"],
        },
    }
    args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
            "--print-timeout", f"{call.timeout_seconds}s"]
    if call.capability == "cli_tools":
        args.append("--sandbox")
    else:
        if call.capability == "web":
            settings["toolPermission"] = "request-review"
            settings["permissions"]["deny"].remove("read_url(*)")
        args += ["--settings", json.dumps(settings, separators=(",", ":"))]
    args += ["--log-file", str(call.work / "agy.log")]
    if call.schema_file is not None:
        args += ["--json-schema", str(call.schema_file)]
    if call.model:
        args += ["--model", call.model]
    if call.effort:
        args += ["--effort", call.effort]
    return args


def _antigravity_result(call: CliCall) -> dict:
    result = {}
    for event in _events(call, "Antigravity"):
        kind = event.get("event")
        if kind == "step_update":
            step = event.get("step_update", event)
            if not isinstance(step, dict):
                raise _invalid("Antigravity")
            if call.capability == "article" and step.get("step_type") == "tool" and step.get("state") == "DONE":
                raise _tool_executed("Antigravity")
        elif kind == "result":
            result = event.get("result", event)
    if not isinstance(result, dict) or not result:
        raise _invalid("Antigravity")
    if result.get("status") != "SUCCESS":
        raise _known_failure(ANTIGRAVITY, call.stderr_tail, json.dumps(result)) or ProviderError("The Antigravity model call failed")
    return result


def _parse_antigravity(call: CliCall) -> dict:
    result = _antigravity_result(call)
    if isinstance(result.get("structured_output"), dict):
        return result["structured_output"]
    response = result.get("response")
    if isinstance(response, str):
        return json_from_text(response, "Antigravity")
    raise _invalid("Antigravity")


def _parse_antigravity_chat(call: CliCall) -> str:
    response = _antigravity_result(call).get("response")
    if not isinstance(response, str) or not response.strip():
        raise _invalid("Antigravity")
    return response.strip()


ANTIGRAVITY = CliSpec(
    "antigravity", _antigravity_args, _parse_antigravity, _parse_antigravity_chat,
    stdin=lambda call: json.dumps({"event": "user", "message": {"content": call.prompt}}, ensure_ascii=False) + "\n",
    failures=(
        (("login", "not authenticated", "unauthorized"), "Antigravity is not signed in or the sign-in expired. Run agy in a terminal to sign in", "authentication_missing"),
        (("usage limit", "quota", "rate limit"), "The Antigravity quota is used up. Try again later", "rate_or_quota_limited"),
        (("unknown flag", "unrecognized", "invalid value for setting"), "The Antigravity CLI version is not compatible with LinkRead. Run agy update", "configuration_invalid"),
    ),
)


def _copilot_args(call: CliCall) -> list[str]:
    call.session_id = str(uuid4())
    args = ["--output-format", "json", "--stream", "on" if call.streaming else "off", "--no-auto-update"]
    if call.capability != "cli_tools":
        args += ["--disallow-temp-dir", "--available-tools"]
        args += ["linkread-no-tools"] if call.capability == "article" else ["web_fetch", "web_search"]
        args += ["--deny-tool", "shell", "write", "read", "memory"]
        if call.capability == "article":
            args.append("url")
        else:
            args += ["--allow-tool", "url"]
        args += ["--disable-builtin-mcps", "--no-custom-instructions", "--no-experimental"]
    args += ["--no-ask-user", "--sync-session=off", "--session-id", call.session_id]
    if call.model:
        args += ["--model", call.model]
    if call.effort:
        args += ["--reasoning-effort", call.effort]
    return args


def _copilot_response(call: CliCall) -> str:
    result = ""
    for event in _events(call, "GitHub Copilot"):
        data = event.get("data", event)
        if not isinstance(data, dict):
            raise _invalid("GitHub Copilot")
        if (call.capability == "article" and event.get("type") == "tool.execution_complete"
                and (call.schema_file is None or data.get("success") is True)):
            raise _tool_executed("GitHub Copilot")
        if event.get("type") == "result" and data.get("exitCode", 0) != 0:
            raise _known_failure(COPILOT, call.stderr_tail, json.dumps(data)) or ProviderError("The GitHub Copilot model call failed")
        if event.get("type") == "assistant.message" and isinstance(data.get("content"), str) and data["content"].strip():
            result = data["content"]
    return result


def _parse_copilot(call: CliCall) -> dict:
    return json_from_text(_copilot_response(call), "GitHub Copilot")


def _parse_copilot_chat(call: CliCall) -> str:
    response = _copilot_response(call).strip()
    if not response:
        raise _invalid("GitHub Copilot")
    return response


def _delete_copilot_session(call: CliCall) -> None:
    if not call.session_id:
        return
    home = call.child_env.get("COPILOT_HOME")
    root = (Path(home) if home and Path(home).is_absolute() else Path.home() / ".copilot") / "session-state"
    if root.is_symlink() or root.parent.is_symlink():
        return
    target = root / call.session_id
    try:
        info = target.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISDIR(info.st_mode) and getattr(info, "st_birthtime", info.st_mtime) >= call.started_at - 1:
        shutil.rmtree(target)


COPILOT = CliSpec(
    "copilot", _copilot_args, _parse_copilot, _parse_copilot_chat,
    env=lambda call: {"COPILOT_DISABLE_LOGIN_SHELL_ENV": "1", "COPILOT_AUTO_UPDATE": "false"},
    env_remove=("COPILOT_ALLOW_ALL", "COPILOT_ASSISTED_APPROVAL", "COPILOT_PLAN_THEN_AUTOPILOT",
                "COPILOT_ENABLE_INTERRUPTED_SESSION_RESTORE", "COPILOT_SKILLS_DIRS"),
    failures=(
        (("login", "not authenticated", "unauthorized", "401"), "GitHub Copilot is not signed in or the sign-in expired. Run copilot login in a terminal", "authentication_missing"),
        (("usage limit", "quota", "rate limit"), "The GitHub Copilot quota is used up. Try again later", "rate_or_quota_limited"),
        (("unknown option", "unexpected argument", "invalid value"), "The GitHub Copilot CLI version is not compatible with LinkRead. Check the CLI version", "configuration_invalid"),
    ),
    cleanup=_delete_copilot_session,
)


SPECS = {spec.tool_id: spec for spec in (COPILOT, ANTIGRAVITY)}


def provider_for(name: str, *, model: str | None = None, executable: str | None = None,
                 reasoning_effort: str | None = None) -> AgentCliProvider | None:
    spec = SPECS.get(name)
    if spec is None:
        return None
    return AgentCliProvider(spec, model=model, executable=executable, reasoning_effort=reasoning_effort)
