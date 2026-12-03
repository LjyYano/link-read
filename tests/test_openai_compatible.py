import pytest

from linkread_desktop.ai.openai_compatible import OpenAICompatibleProvider, validate_base_url
from linkread_desktop.ai.provider import ProviderError, make_provider


@pytest.mark.parametrize("url", [
    "ftp://api.example.com/v1", "http://api.example.com/v1", "http://[::2]/v1",
    "https://user:password@example.com/v1", "https://api.example.com/v1?token=secret",
    "https://api.example.com/v1#fragment", "https://api.example.com/v1/chat/completions",
])
def test_reject_unsafe_base_urls(url):
    with pytest.raises(ProviderError):
        validate_base_url(url)


def test_supports_nonstandard_api_root_and_local_development():
    assert validate_base_url("https://dashscope.aliyuncs.com/compatible-mode/v1/") == (
        "https://dashscope.aliyuncs.com/compatible-mode/v1")
    assert validate_base_url("http://127.0.0.1:8000/v1") == "http://127.0.0.1:8000/v1"
    assert validate_base_url("http://[::1]:8000/v1") == "http://[::1]:8000/v1"


def test_api_requires_model_and_token(monkeypatch):
    monkeypatch.delenv("LINKREAD_API_TOKEN", raising=False)
    with pytest.raises(ProviderError, match="Token"):
        make_provider("api", base_url="https://api.example.com/v1", model="model")
    with pytest.raises(ProviderError, match="model"):
        make_provider("api", base_url="https://api.example.com/v1", token="secret")


def test_api_chat_completions_schema_and_secret_not_logged(monkeypatch):
    seen = {}
    class Response:
        status_code = 200
        def json(self):
            return {"choices": [{"message": {"content": '{"summary": "有效结果"}'}}]}
    def fake_post(url, **kwargs):
        seen.update(url=url, **kwargs)
        return Response()
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", fake_post)
    api = make_provider("api", base_url="https://example.com/compatible/v1/",
                        model="some-chat-model", token="private-token")
    result = api.generate("原始字幕", {"type": "object", "properties": {"summary": {"type": "string"}}},
                          timeout_seconds=60)
    assert result == {"summary": "有效结果"}
    assert seen["url"] == "https://example.com/compatible/v1/chat/completions"
    assert seen["headers"]["Authorization"] == "Bearer private-token"
    assert seen["json"]["model"] == "some-chat-model"
    assert seen["json"]["messages"][1]["content"] == "原始字幕"
    assert seen["allow_redirects"] is False
    assert seen["timeout"] == (15, 60)
    assert "private-token" not in repr(result)


@pytest.mark.parametrize("capability", ["article", "web", "cli_tools"])
def test_api_chat_uses_standard_text_completion(monkeypatch, capability):
    seen = {}

    class Response:
        status_code = 200

        def json(self):
            return {"choices": [{"message": {"content": "  Water [[cue:1]].  "}}]}

    def fake_post(url, **kwargs):
        seen.update(url=url, **kwargs)
        return Response()

    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", fake_post)
    api = OpenAICompatibleProvider(base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
                                   model="offline-model", token="private-token")
    assert api.chat("Question?", timeout_seconds=25, capability=capability) == "Water [[cue:1]]."
    assert seen["url"].endswith("/v1/chat/completions")
    assert seen["json"]["messages"] == [{"role": "user", "content": "Question?"}]
    assert seen["json"]["model"] == "offline-model"
    assert {"response_format", "tools"}.isdisjoint(seen["json"])
    assert seen["allow_redirects"] is False and seen["timeout"] == (15, 25)


def test_api_text_chat_honors_cancellation_before_sending(monkeypatch):
    from threading import Event

    cancel = Event()
    cancel.set()
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post",
                        lambda *_args, **_kwargs: pytest.fail("Cancelled chat sent an HTTP request"))
    api = OpenAICompatibleProvider(base_url="http://127.0.0.1:8000/v1", model="offline-model", token="")
    with pytest.raises(ProviderError) as error:
        api.chat("Question?", timeout_seconds=5, cancel=cancel)
    assert error.value.code == "cancelled"


def test_api_streams_sse_as_each_chunk_arrives_and_retries_before_emitting(monkeypatch):
    received = []
    calls = []

    class StreamingResponse:
        status_code = 200
        headers = {"Content-Type": "text/event-stream; charset=utf-8"}
        closed = False

        def iter_lines(self, *, chunk_size, decode_unicode):
            assert chunk_size == 1 and decode_unicode and self.encoding == "utf-8"
            yield ": keepalive"
            yield 'data: {"choices":[{"delta":{"role":"assistant"}}]}'
            yield 'data: {"choices":[{"delta":{"content":"水流 "}}]}'
            assert received == ["水流 "]
            yield 'data: {"choices":[{"delta":{"content":"[[cue:1]]."}}]}'
            yield 'data: {"choices":[],"usage":{}}'
            assert received == ["水流 ", "[[cue:1]]."]
            yield "data: [DONE]"
            pytest.fail("Read past the SSE terminator")

        def close(self):
            self.closed = True

    stream = StreamingResponse()
    transient = StreamingResponse()
    transient.status_code = 500
    responses = iter((transient, stream))

    def post(url, **options):
        assert url == "https://example.com/v1/chat/completions"
        calls.append(options)
        return next(responses)

    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", post)
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible._sleep", lambda delay: None)
    api = OpenAICompatibleProvider(base_url="https://example.com/v1", model="offline-model", token="private-token")
    assert api.chat_stream("Question?", timeout_seconds=15, on_delta=received.append) == "水流 [[cue:1]]."
    assert len(calls) == 2 and all(call["stream"] and call["json"]["stream"] and not call["allow_redirects"] for call in calls)
    assert transient.closed and stream.closed


def test_api_stream_json_fallback_returns_only_the_final_answer(monkeypatch):
    class Response:
        status_code = 200
        headers = {"Content-Type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"content": " Final answer. "}}]}

    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", lambda *a, **kw: Response())
    api = OpenAICompatibleProvider(base_url="http://localhost:8000/v1", model="offline-model", token="")
    assert api.chat_stream("Question?", timeout_seconds=5, on_delta=lambda _: pytest.fail("JSON fallback emitted a delta")) == "Final answer."


def test_sse_reader_emits_text_while_a_local_http_response_is_still_open():
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import json
    from threading import Event, Thread

    first_received = Event()
    connection_continued = Event()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.path == "/v1/chat/completions"
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert request["stream"] is True
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b'data: {"choices":[{"delta":{"content":"Live "}}]}\n\n')
            self.wfile.flush()
            if first_received.wait(2):
                connection_continued.set()
                self.wfile.write(b'data: {"choices":[{"delta":{"content":"answer."}}]}\n\ndata: [DONE]\n\n')

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        serving = Thread(target=server.serve_forever, daemon=True)
        serving.start()
        chunks = []

        def receive(chunk):
            chunks.append(chunk)
            first_received.set()

        try:
            api = OpenAICompatibleProvider(
                base_url=f"http://127.0.0.1:{server.server_port}/v1", model="offline-model", token="",
            )
            assert api.chat_stream("Question?", timeout_seconds=5, on_delta=receive) == "Live answer."
            assert connection_continued.is_set() and chunks == ["Live ", "answer."]
        finally:
            server.shutdown()
            serving.join()


def test_api_stream_cancel_stops_after_first_delta(monkeypatch):
    from threading import Event
    cancel = Event()
    received = []
    requests = []

    class Response:
        status_code = 200
        headers = {"Content-Type": "text/event-stream"}

        def iter_lines(self, **options):
            yield 'data: {"choices":[{"delta":{"content":"First"}}]}'
            yield 'data: {"choices":[{"delta":{"content":"Second"}}]}'

    def post(*args, **kwargs):
        requests.append(args)
        return Response()

    def receive(chunk):
        received.append(chunk)
        cancel.set()

    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", post)
    api = OpenAICompatibleProvider(base_url="http://localhost:8000/v1", model="offline-model", token="")
    with pytest.raises(ProviderError) as error:
        api.chat_stream("Question?", timeout_seconds=5, on_delta=receive, cancel=cancel)
    assert error.value.code == "cancelled"
    assert received == ["First"] and len(requests) == 1


@pytest.mark.parametrize("status,expected", [
    (302, "redirect"), (401, "Token"), (403, "permission"), (429, "quota"), (503, "503"),
])
def test_api_errors_do_not_echo_response_or_secret(monkeypatch, status, expected):
    class Response:
        status_code = status
        text = "private-token VERY PRIVATE transcript"
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", lambda *a, **k: Response())
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible._sleep", lambda *_: None)
    api = OpenAICompatibleProvider(base_url="https://api.example.com/v1", model="test", token="private-token")
    with pytest.raises(ProviderError) as error:
        api.generate("原始字幕", {"type": "object"}, timeout_seconds=20)
    assert expected in str(error.value)
    assert "private-token" not in str(error.value)
    assert "VERY PRIVATE" not in str(error.value)


def test_api_rejects_invalid_response(monkeypatch):
    class Response:
        status_code = 200
        def json(self):
            return {"choices": [{"message": {"content": "not json"}}]}
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", lambda *a, **k: Response())
    api = OpenAICompatibleProvider(base_url="https://api.example.com/v1", model="test", token="private")
    with pytest.raises(ProviderError, match="The API did not return valid structured JSON. Check that the model supports instruction following"):
        api.generate("hello", {"type": "object"}, timeout_seconds=20)


def test_api_connection_uses_active_model_with_no_schema(monkeypatch):
    seen = {}
    class Response:
        status_code = 200
        def json(self):
            return {"choices": [{"message": {"role": "assistant", "content": "OK"}}]}
    def fake_post(url, **kwargs):
        seen.update(url=url, **kwargs)
        return Response()
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", fake_post)
    api = OpenAICompatibleProvider(base_url="https://api.example.com/v1", model="model-1", token="secret")
    assert api.test_connection(timeout_seconds=20) is None
    assert seen["url"] == "https://api.example.com/v1/chat/completions"
    assert seen["json"]["model"] == "model-1"
    assert seen["json"]["max_tokens"] == 32
    assert seen["allow_redirects"] is False


@pytest.mark.parametrize("status,expected", [
    (401, "Token"), (403, "permission"), (404, "Base URL"), (429, "quota"), (502, "HTTP 502"),
])
def test_api_connection_failure_does_not_echo_tokens(monkeypatch, status, expected):
    class Response:
        status_code = status
        text = "secret-key SHOULD NEVER LEAK"
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", lambda *args, **kwargs: Response())
    api = OpenAICompatibleProvider(base_url="https://api.example.com/v1", model="model-1", token="secret-key")
    with pytest.raises(ProviderError) as error:
        api.test_connection()
    assert expected in str(error.value)
    assert "secret-key" not in str(error.value)


def test_api_connection_rejects_non_chat_completions(monkeypatch):
    class Response:
        status_code = 200
        def json(self):
            return {"hello": "world"}
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", lambda *args, **kwargs: Response())
    api = OpenAICompatibleProvider(base_url="https://api.example.com/v1", model="model-1", token="secret")
    with pytest.raises(ProviderError, match="The server responded but did not return a Chat Completions-compatible result"):
        api.test_connection()


def test_dashscope_disables_thinking_by_default_and_falls_back_on_http_400(monkeypatch):
    bodies = []

    class Response:
        def __init__(self, status_code, payload=None):
            self.status_code = status_code
            self._payload = payload

        def json(self):
            return self._payload

    def fake_post(url, **kwargs):
        bodies.append(dict(kwargs["json"]))
        if kwargs["json"].get("enable_thinking") is False and len(bodies) == 1:
            return Response(400, {"error": {"message": "enable_thinking unsupported"}})
        return Response(200, {"choices": [{"message": {"content": '{"ok": true}'}}]})

    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", fake_post)
    api = OpenAICompatibleProvider(
        base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
        model="qwq-thinking-only",
        token="secret",
    )
    assert api.generate("hello", {"type": "object"}, timeout_seconds=30) == {"ok": True}
    assert bodies[0]["enable_thinking"] is False
    assert bodies[0]["response_format"] == {"type": "json_object"}
    assert "enable_thinking" not in bodies[1]
    assert "response_format" not in bodies[1]
    # Subsequent call remembers fallback and does not trigger another 400.
    assert api.generate("hello again", {"type": "object"}, timeout_seconds=30) == {"ok": True}
    assert len(bodies) == 3 and "enable_thinking" not in bodies[2] and "response_format" not in bodies[2]


def test_non_dashscope_endpoint_does_not_send_enable_thinking(monkeypatch):
    seen = {}

    class Response:
        status_code = 200

        def json(self):
            return {"choices": [{"message": {"content": '{"ok": true}'}}]}

    def fake_post(url, **kwargs):
        seen.update(kwargs["json"])
        return Response()

    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", fake_post)
    api = OpenAICompatibleProvider(base_url="https://api.example.com/v1", model="gpt-4o-mini", token="secret")
    assert api.generate("hello", {"type": "object"}, timeout_seconds=30) == {"ok": True}
    assert "enable_thinking" not in seen


def test_pooled_connection_reset_retries_once_but_timeout_never_retries(monkeypatch):
    import requests as req

    api = OpenAICompatibleProvider(base_url="https://api.example.com/v1", model="gpt-4o-mini", token="secret")
    attempts = 0

    class Response:
        status_code = 200

        def json(self):
            return {"choices": [{"message": {"content": '{"ok": true}'}}]}

    def flaky_session_post(url, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise req.ConnectionError("remote closed idle socket")
        return Response()

    monkeypatch.setattr(api._session, "post", flaky_session_post)
    assert api.generate("hello", {"type": "object"}, timeout_seconds=30) == {"ok": True}
    assert attempts == 2

    timeouts = 0

    def slow_session_post(url, **kwargs):
        nonlocal timeouts
        timeouts += 1
        raise req.Timeout("timed out")

    monkeypatch.setattr(api._session, "post", slow_session_post)
    with pytest.raises(ProviderError, match="timed out"):
        api.generate("hello", {"type": "object"}, timeout_seconds=30)
    assert timeouts == 1


def test_transient_429_and_503_retry_with_backoff_and_single_line_fence(monkeypatch):
    sleeps = []
    calls = 0

    class Response:
        def __init__(self, status_code, headers=None, payload=None):
            self.status_code = status_code
            self.headers = headers or {}
            self._payload = payload
            self.closed = False

        def json(self):
            return self._payload

        def close(self):
            self.closed = True

    responses = [
        Response(429, headers={"Retry-After": "2"}),
        Response(503),
        Response(200, payload={"choices": [{"message": {"content": '```{"ok": true}```'}}]}),
    ]

    def fake_post(url, **kwargs):
        nonlocal calls
        resp = responses[calls]
        calls += 1
        return resp

    monkeypatch.setattr("linkread_desktop.ai.openai_compatible.requests.post", fake_post)
    monkeypatch.setattr("linkread_desktop.ai.openai_compatible._sleep", sleeps.append)
    api = OpenAICompatibleProvider(base_url="https://api.example.com/v1", model="gpt-4o-mini", token="secret")
    assert api.generate("hello", {"type": "object"}, timeout_seconds=30) == {"ok": True}
    assert calls == 3
    assert sleeps[0] == 2.0 and len(sleeps) == 2
    assert all(r.closed for r in responses)


def test_concurrent_workers_use_isolated_thread_local_sessions():
    from concurrent.futures import ThreadPoolExecutor
    import threading

    api = OpenAICompatibleProvider(base_url="https://api.example.com/v1", model="gpt-4o-mini", token="secret")
    barrier = threading.Barrier(4)

    def worker():
        session = api._thread_session()
        barrier.wait(timeout=5)
        return id(session)

    with ThreadPoolExecutor(max_workers=4) as pool:
        session_ids = [f.result() for f in [pool.submit(worker) for _ in range(4)]]
    assert len(set(session_ids)) == 4


def test_subprocess_providers_and_ffmpeg_never_inherit_linkread_secret_tokens(monkeypatch, tmp_path):
    from pathlib import Path
    import subprocess
    from linkread_desktop.ai.provider import ClaudeProvider, CodexProvider
    from linkread_desktop.asr.segments import split_audio

    monkeypatch.setenv("LINKREAD_API_TOKEN", "chat-secret")
    monkeypatch.setenv("LINKREAD_ASR_TOKEN", "asr-secret")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "claude-secret")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "claude-auth-secret")

    seen_envs = {}

    def fake_codex_run(cmd, **kwargs):
        seen_envs["codex"] = kwargs["env"]
        answer = Path(cmd[cmd.index("--output-last-message") + 1])
        answer.write_text('{"ok": true}', encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    def fake_claude_run(cmd, **kwargs):
        seen_envs["claude"] = kwargs["env"]
        return subprocess.CompletedProcess(cmd, 0, stdout='{"structured_output": {"ok": true}}', stderr="")

    monkeypatch.setattr("linkread_desktop.ai.provider.shutil.which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr("linkread_desktop.ai.provider.subprocess.run", fake_codex_run)
    assert CodexProvider().generate("hi", {"type": "object"}, timeout_seconds=10) == {"ok": True}
    assert "LINKREAD_API_TOKEN" not in seen_envs["codex"]
    assert "LINKREAD_ASR_TOKEN" not in seen_envs["codex"]
    assert "ANTHROPIC_API_KEY" not in seen_envs["codex"]
    assert "ANTHROPIC_AUTH_TOKEN" not in seen_envs["codex"]

    monkeypatch.setattr("linkread_desktop.ai.provider.subprocess.run", fake_claude_run)
    assert ClaudeProvider().generate("hi", {"type": "object"}, timeout_seconds=10) == {"ok": True}
    assert "LINKREAD_API_TOKEN" not in seen_envs["claude"]
    assert "LINKREAD_ASR_TOKEN" not in seen_envs["claude"]
    assert seen_envs["claude"].get("ANTHROPIC_API_KEY") == "claude-secret"

    def fake_ffmpeg_run(cmd, **kwargs):
        seen_envs["ffmpeg"] = kwargs["env"]
        raise subprocess.CalledProcessError(1, cmd)

    monkeypatch.setattr("linkread_desktop.asr.segments.ffmpeg_binary", lambda *_: "/usr/bin/ffmpeg")
    monkeypatch.setattr("linkread_desktop.asr.segments.subprocess.run", fake_ffmpeg_run)
    audio = tmp_path / "audio.m4a"
    audio.write_bytes(b"fake")
    with pytest.raises(Exception):
        split_audio(audio, tmp_path, minutes=5, duration_ms=600_000)
    assert "LINKREAD_API_TOKEN" not in seen_envs["ffmpeg"]
    assert "LINKREAD_ASR_TOKEN" not in seen_envs["ffmpeg"]
    assert "ANTHROPIC_API_KEY" not in seen_envs["ffmpeg"]
    assert "ANTHROPIC_AUTH_TOKEN" not in seen_envs["ffmpeg"]


def test_claude_provider_inherits_cc_switch_settings_env_in_bare_mode(monkeypatch, tmp_path):
    import json
    import subprocess
    from linkread_desktop.ai.provider import ClaudeProvider

    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("ANTHROPIC_BASE_URL", raising=False)
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    (tmp_path / "settings.json").write_text(json.dumps({
        "env": {
            "ANTHROPIC_AUTH_TOKEN": "cc-switch-token",
            "ANTHROPIC_BASE_URL": "https://open.bigmodel.cn/api/anthropic",
            "ANTHROPIC_MODEL": "glm-5.4[1m]",
            "UNRELATED_SECRET": "must-not-be-copied",
        }
    }), encoding="utf-8")

    seen = {}

    def fake_run(cmd, **kwargs):
        seen["cmd"] = cmd
        seen["env"] = kwargs["env"]
        return subprocess.CompletedProcess(cmd, 0, stdout='{"structured_output": {"ok": true}}', stderr="")

    monkeypatch.setattr("linkread_desktop.ai.provider.shutil.which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr("linkread_desktop.ai.provider.subprocess.run", fake_run)
    assert ClaudeProvider().generate("hi", {"type": "object"}, timeout_seconds=10) == {"ok": True}
    assert seen["cmd"][:3] == ["claude", "--bare", "-p"]
    assert seen["env"]["ANTHROPIC_AUTH_TOKEN"] == "cc-switch-token"
    assert seen["env"]["ANTHROPIC_BASE_URL"] == "https://open.bigmodel.cn/api/anthropic"
    assert seen["env"]["ANTHROPIC_MODEL"] == "glm-5.4[1m]"
    assert "UNRELATED_SECRET" not in seen["env"]
