import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

import pytest

from linkread_desktop.ai.agent_cli import SPECS
from linkread_desktop.ai.provider import ProviderError, make_provider
from linkread_desktop.ai.tools import cli_tool_ids


SCHEMA = {"type": "object", "properties": {"answer": {"type": "integer"}}, "required": ["answer"]}
PROMPT = "Synthetic input with a unique subtitle marker."
AGY_RESULT = {"event": "result", "result": {"status": "SUCCESS", "structured_output": {"answer": 42}}}
COPILOT_RESULT = {"type": "assistant.message", "data": {"content": '```json\n{"answer": 42}\n```'}}


@pytest.fixture
def fake_cli(tmp_path, monkeypatch):
    executable = tmp_path / "fake-cli"
    record = tmp_path / "invocations.jsonl"
    monkeypatch.setenv("FAKE_RECORD", str(record))
    monkeypatch.setenv("FAKE_EVENTS", "[]")
    executable.write_text(f"#!{sys.executable}\n" + """
import json
import os
from pathlib import Path
import subprocess
import sys
import time

args = sys.argv[1:]
stdin = sys.stdin.read()
record = Path(os.environ["FAKE_RECORD"])
with record.open("a") as output:
    output.write(json.dumps({"args": args, "cwd": os.getcwd(), "stdin": stdin, "env": {
        key: value for key, value in os.environ.items()
        if key.startswith(("ANTHROPIC_", "LINKREAD_", "COPILOT_"))
    }
    }) + "\\n")

if "--session-id" in args and "COPILOT_HOME" in os.environ:
    folder = Path(os.environ["COPILOT_HOME"]) / "session-state" / args[args.index("--session-id") + 1]
    folder.mkdir(parents=True)
    (folder / "generated.json").write_text("synthetic")

for event in json.loads(os.environ["FAKE_EVENTS"]):
    print(json.dumps(event), flush=True)
if os.environ.get("FAKE_CHILD"):
    subprocess.Popen([sys.executable, "-c", "import time; from pathlib import Path; import sys; "
                      "time.sleep(2); Path(sys.argv[1]).touch()", os.environ["FAKE_CHILD"]])
    Path(os.environ["FAKE_CHILD"] + ".ready").touch()
if os.environ.get("FAKE_HANG"):
    time.sleep(30)
""", encoding="utf-8")
    executable.chmod(0o700)
    return executable, record


def events(monkeypatch, *output):
    monkeypatch.setenv("FAKE_EVENTS", json.dumps(output))


def invocations(record):
    return [json.loads(line) for line in record.read_text().splitlines()]


def test_registry_and_adapter_specs_have_the_same_tools():
    assert set(SPECS) == set(cli_tool_ids()) - {"codex", "claude"}
    assert make_provider("antigravity").executable == "agy"
    with pytest.raises(ProviderError, match="The model name is invalid. Check Settings"):
        make_provider("copilot", model="--allow-all")


@pytest.mark.parametrize(("name", "output"), [
    ("antigravity", [AGY_RESULT]),
    ("copilot", [COPILOT_RESULT]),
])
def test_cli_generates_from_stdin_in_a_private_workspace(name, output, fake_cli, monkeypatch):
    executable, record = fake_cli
    for key in ("LINKREAD_API_TOKEN", "LINKREAD_ASR_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS"):
        monkeypatch.setenv(key, "secret")
    monkeypatch.setenv("COPILOT_ALLOW_ALL", "1")
    events(monkeypatch, *output)
    provider = make_provider(name, executable=str(executable), model="example/model",
                             reasoning_effort="high")
    assert provider.generate(PROMPT, SCHEMA, timeout_seconds=5) == {"answer": 42}
    [request] = invocations(record)
    args, env = request["args"], request["env"]
    assert PROMPT not in " ".join(args)
    assert "example/model" in args
    assert PROMPT in request["stdin"]
    assert "JSON Schema" in request["stdin"]
    assert not Path(request["cwd"]).exists()
    assert all(not key.startswith(("ANTHROPIC_", "LINKREAD_")) or key == "LINKREAD_WATCH_PARENT" for key in env)
    if name == "antigravity":
        settings = json.loads(args[args.index("--settings") + 1])
        assert settings["agentMode"] == "" and settings["toolPermission"] == "strict"
        assert settings["allowNonWorkspaceAccess"] is False
        assert set(settings["permissions"]["deny"]) == {
            "read_file(*)", "write_file(*)", "command(*)", "unsandboxed(*)",
            "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)",
        }
        assert "--json-schema" in args
        assert json.loads(request["stdin"])["event"] == "user"
    else:
        assert args[args.index("--available-tools") + 1] == "linkread-no-tools"
        assert args[args.index("--deny-tool") + 1:args.index("--deny-tool") + 6] == ["shell", "write", "read", "memory", "url"]
        assert "--sync-session=off" in args
        assert "COPILOT_ALLOW_ALL" not in env


@pytest.mark.parametrize("name", ["antigravity", "copilot"])
@pytest.mark.parametrize("capability", ["article", "web", "cli_tools"])
def test_cli_chat_text_and_capability_controls(name, capability, fake_cli, monkeypatch):
    executable, record = fake_cli
    response = "  Water moves. [[cue:0]]  "
    if name == "antigravity":
        tool_event = {"event": "step_update", "step_update": {"step_type": "tool", "state": "DONE"}}
        result_event = {"event": "result", "result": {"status": "SUCCESS", "response": response}}
    else:
        tool_event = {"type": "tool.execution_complete", "data": {"success": True}}
        result_event = {"type": "assistant.message", "data": {"content": response}}
    monkeypatch.setenv("LINKREAD_API_TOKEN", "secret")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "secret")
    monkeypatch.setenv("COPILOT_ALLOW_ALL", "1")
    monkeypatch.setenv("COPILOT_SKILLS_DIRS", "configured-skills")
    events(monkeypatch, *([tool_event] if capability != "article" else []), result_event)
    provider = make_provider(name, executable=str(executable), model="offline-model", reasoning_effort="high")
    assert provider.chat(PROMPT, timeout_seconds=5, capability=capability) == response.strip()
    [request] = invocations(record)
    args, env = request["args"], request["env"]
    assert args[args.index("--model") + 1] == "offline-model"
    assert {"--json-schema", "--dangerously-skip-permissions", "--dangerously-bypass-approvals-and-sandbox"}.isdisjoint(args)
    assert {"LINKREAD_API_TOKEN", "ANTHROPIC_API_KEY"}.isdisjoint(env)
    assert "JSON Schema" not in request["stdin"] and not Path(request["cwd"]).exists()
    if name == "antigravity":
        assert json.loads(request["stdin"])["message"]["content"] == PROMPT
        assert args[args.index("--effort") + 1] == "high"
        assert "--disable-slash-commands" in args and args[args.index("--print-timeout") + 1] == "5s"
        assert ("--sandbox" in args) == (capability == "cli_tools")
        assert ("--settings" in args) == (capability != "cli_tools")
        if capability != "cli_tools":
            settings = json.loads(args[args.index("--settings") + 1])
            assert settings["allowNonWorkspaceAccess"] is False
            assert set(settings["permissions"]["deny"]) >= {
                "read_file(*)", "write_file(*)", "command(*)", "unsandboxed(*)", "execute_url(*)",
                "download_url(*)", "mcp(*)",
            }
            assert ("read_url(*)" in settings["permissions"]["deny"]) == (capability == "article")
            if capability == "web":
                assert settings["toolPermission"] == "request-review"
                assert "allow" not in settings["permissions"]
    else:
        assert request["stdin"] == PROMPT
        assert args[args.index("--reasoning-effort") + 1] == "high"
        assert {"--output-format", "--stream", "off", "--no-auto-update", "--no-ask-user",
                "--sync-session=off", "--session-id"}.issubset(args)
        assert "COPILOT_ALLOW_ALL" not in env
        assert ("COPILOT_SKILLS_DIRS" in env) == (capability == "cli_tools")
        restrictions = {"--available-tools", "--deny-tool", "--disable-builtin-mcps",
                        "--no-custom-instructions", "--disallow-temp-dir", "--no-experimental"}
        if capability == "cli_tools":
            assert restrictions.isdisjoint(args)
        else:
            assert restrictions.issubset(args)
            if capability == "web":
                assert args[args.index("--available-tools") + 1:args.index("--deny-tool")] == ["web_fetch", "web_search"]
                assert args[args.index("--deny-tool") + 1:args.index("--allow-tool")] == ["shell", "write", "read", "memory"]
            else:
                assert args[args.index("--available-tools") + 1] == "linkread-no-tools"
                assert "url" in args

    if capability == "article":
        events(monkeypatch, tool_event, result_event)
        with pytest.raises(ProviderError, match="made tool calls") as raised:
            provider.chat(PROMPT, timeout_seconds=5)
        assert raised.value.code == "model_output_invalid" and not raised.value.retryable


@pytest.mark.parametrize(("name", "output"), [
    ("antigravity", [{"event": "step_update", "step_update": {"step_type": "tool", "state": "DONE"}}, AGY_RESULT]),
    ("copilot", [{"type": "tool.execution_complete", "data": {"success": True}}, COPILOT_RESULT]),
])
def test_successful_tool_execution_rejects_response(name, output, fake_cli, monkeypatch):
    events(monkeypatch, *output)
    provider = make_provider(name, executable=str(fake_cli[0]))
    with pytest.raises(ProviderError, match="The .+? CLI made tool calls; this result was discarded") as error:
        provider.generate(PROMPT, SCHEMA, timeout_seconds=5)
    assert error.value.code == "model_output_invalid"
    assert error.value.retryable is False


@pytest.mark.parametrize("name", ["antigravity", "copilot"])
def test_agent_chat_streams_assistant_events_and_rejects_article_tools(name, fake_cli, monkeypatch):
    if name == "antigravity":
        def partial(text):
            return {"event": "step_update", "step_update": {"step_type": "agent_response", "text_delta": text}}
        result = {"event": "result", "result": {"status": "SUCCESS", "response": "Live answer."}}
        tool = {"event": "step_update", "step_update": {"step_type": "tool", "state": "DONE"}}
    else:
        def partial(text):
            return {"type": "assistant.message_delta", "data": {"messageId": "a", "deltaContent": text}}
        result = {"type": "assistant.message", "data": {"content": "Live answer."}}
        tool = {"type": "tool.execution_complete", "data": {"success": True}}
    executable, record = fake_cli
    provider = make_provider(name, executable=str(executable))
    received = []
    events(monkeypatch, partial("Live "), partial("answer."), result)
    assert provider.chat_stream(PROMPT, timeout_seconds=5, on_delta=received.append) == "Live answer."
    assert received == ["Live ", "answer."]
    if name == "copilot":
        [call] = invocations(record)
        assert call["args"][call["args"].index("--stream") + 1] == "on"

    received.clear()
    events(monkeypatch, tool, partial("Should not be emitted"), result)
    with pytest.raises(ProviderError, match="made tool calls"):
        provider.chat_stream(PROMPT, timeout_seconds=5, on_delta=received.append)
    assert not received


def test_timeout_ends_the_cli_process_group(fake_cli, monkeypatch, tmp_path):
    marker = tmp_path / "descendant-was-running"
    monkeypatch.setenv("FAKE_CHILD", str(marker))
    monkeypatch.setenv("FAKE_HANG", "1")
    provider = make_provider("antigravity", executable=str(fake_cli[0]))
    with pytest.raises(ProviderError) as error:
        provider.generate(PROMPT, SCHEMA, timeout_seconds=1)
    assert error.value.code == "model_timeout"
    assert invocations(fake_cli[1])
    time.sleep(2)
    assert not marker.exists()


@pytest.mark.parametrize("stop", ["sigterm", "parent_pipe"])
def test_sidecar_shutdown_stops_a_detached_agent(fake_cli, monkeypatch, tmp_path, stop):
    marker = tmp_path / "descendant-was-running"
    ready = tmp_path / "descendant-was-running.ready"
    subtitle = tmp_path / "sample.srt"
    subtitle.write_text("1\n00:00:00,000 --> 00:00:03,000\nA sentence about the community garden.\n")
    monkeypatch.setenv("FAKE_CHILD", str(marker))
    monkeypatch.setenv("FAKE_HANG", "1")
    if stop == "parent_pipe":
        monkeypatch.setenv("LINKREAD_WATCH_PARENT", "1")
    with subprocess.Popen(
        [sys.executable, "-m", "linkread_desktop.desktop", "--library", str(tmp_path / "library"),
         "generate", "--provider", "antigravity", "--executable", str(fake_cli[0]), "--local-file", str(subtitle)],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ) as sidecar:
        try:
            deadline = time.monotonic() + 10
            while not ready.exists() and sidecar.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            assert ready.exists()
            if stop == "sigterm":
                sidecar.send_signal(signal.SIGTERM)
            else:
                sidecar.stdin.close()
            assert sidecar.wait(timeout=5) != 0
        finally:
            if sidecar.poll() is None:
                sidecar.kill()
    time.sleep(2)
    assert not marker.exists()
    assert all(not Path(call["cwd"]).exists() for call in invocations(fake_cli[1]))


def test_copilot_only_removes_the_session_id_linkread_assigned(fake_cli, monkeypatch, tmp_path):
    home = tmp_path / "copilot-home"
    uid = "9ddf39b5-8d76-43be-870b-b3f42fe2fe82"
    existing_session = home / "session-state" / uid
    existing_session.mkdir(parents=True)
    monkeypatch.setenv("COPILOT_HOME", str(home))
    events(monkeypatch, {"type": "session.start", "data": {"sessionId": uid}}, COPILOT_RESULT)
    provider = make_provider("copilot", executable=str(fake_cli[0]))
    assert provider.generate(PROMPT, SCHEMA, timeout_seconds=5) == {"answer": 42}
    assert list(existing_session.parent.iterdir()) == [existing_session]
