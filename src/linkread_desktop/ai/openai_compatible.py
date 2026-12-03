"""OpenAI-compatible Chat Completions backend for LinkRead structured prompts.

The Token is supplied by macOS Keychain through LINKREAD_API_TOKEN
or directly to this Python class. It is not written into project files.
"""

from collections.abc import Callable
import json
import os
import random
import threading
import time
from urllib.parse import urlsplit

import requests
from requests.adapters import HTTPAdapter

from .provider import ChatCapability, ProviderError, schema_system_prompt

_DEFAULT_POST = requests.post
_TRANSIENT_STATUSES = frozenset({429, 502, 503, 504})
_RETRY_DELAYS = (1.0, 2.5)
_sleep = time.sleep


def _close_response(response) -> None:
    close = getattr(response, "close", None)
    if callable(close):
        close()


def _retry_delay(response, attempt: int) -> float:
    headers = getattr(response, "headers", None)
    if headers and hasattr(headers, "get"):
        raw = headers.get("Retry-After")
        if raw is not None:
            try:
                parsed = float(str(raw).strip())
                if 0 < parsed <= 10.0:
                    return parsed
                if parsed > 10.0:
                    return 10.0
            except ValueError:
                pass
    return _RETRY_DELAYS[attempt] * random.uniform(0.8, 1.2)


def _is_dashscope_endpoint(base_url: str) -> bool:
    host = (urlsplit(base_url).hostname or "").lower()
    return (host in {"dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "dashscope-us.aliyuncs.com"}
            or host.endswith(".maas.aliyuncs.com"))


def _http_failure(status: int) -> ProviderError:
    if status == 401:
        return ProviderError("API authentication failed (401). Check the Token", code="authentication_failed", retryable=False, action="settings")
    if status == 403:
        return ProviderError("The API has no access permission (403). Check the model authorization", code="permission_denied", retryable=False, action="settings")
    if status == 429:
        return ProviderError("API rate or quota limit reached (429). Check the service quota and try again", code="rate_or_quota_limited", retryable=True, action="settings")
    if status >= 500:
        return ProviderError(f"The API service is temporarily unavailable (HTTP {status})", code="service_unavailable")
    return ProviderError(f"The API server returned HTTP {status}. Check the URL and model", code="configuration_invalid", retryable=False, action="settings")


def is_loopback_base_url(base_url: str) -> bool:
    parsed = urlsplit(base_url)
    return parsed.scheme == "http" and (parsed.hostname or "").lower() in {"localhost", "127.0.0.1", "::1"}


def validate_base_url(value: str) -> str:
    """Accept HTTPS API roots, or HTTP loopback for locally hosted servers."""
    value = value.strip().rstrip("/")
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError as exc:
        raise ProviderError("The Base URL is invalid", code="configuration_invalid", retryable=False, action="settings") from exc
    loopback = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
    if (not parsed.hostname or parsed.username is not None or parsed.password is not None
            or parsed.query or parsed.fragment or (parsed.scheme != "https"
            and not (parsed.scheme == "http" and loopback))):
        raise ProviderError("The Base URL needs HTTPS (localhost may use HTTP) and cannot include credentials, query parameters, or a fragment", code="configuration_invalid", retryable=False, action="settings")
    if port is not None and not (1 <= port <= 65535):
        raise ProviderError("The Base URL port is invalid", code="configuration_invalid", retryable=False, action="settings")
    if parsed.path.rstrip("/").endswith("/chat/completions"):
        raise ProviderError("Enter the API root URL (usually ending in /v1) and do not include /chat/completions", code="configuration_invalid", retryable=False, action="settings")
    return value


class OpenAICompatibleProvider:
    name = "api"
    supports_cancel = True

    def __init__(self, *, base_url: str, model: str, token: str | None = None):
        self.base_url = validate_base_url(base_url)
        self.model = model.strip()
        if not self.model or len(self.model) > 256 or any(ord(c) < 32 for c in self.model):
            raise ProviderError("Enter a valid model name", code="configuration_invalid", retryable=False, action="settings")
        self._token = token if token is not None else os.environ.get("LINKREAD_API_TOKEN", "")
        if any(ord(c) < 32 or ord(c) == 127 for c in self._token):
            raise ProviderError("No API Token is configured. Enter the API Token in Settings", code="authentication_missing", retryable=False, action="settings")
        if not self._token and not is_loopback_base_url(self.base_url):
            raise ProviderError("No API Token is configured. Enter the API Token in Settings", code="authentication_missing", retryable=False, action="settings")
        # Hybrid Qwen3/3.5/3.8 models on DashScope default to slow thinking mode.
        # Disable it for structured extraction unless the chosen model rejects it.
        dashscope = _is_dashscope_endpoint(self.base_url)
        self._lock = threading.Lock()
        self._disable_thinking = dashscope
        self._use_json_object = dashscope
        self._local = threading.local()
        self._sessions: list[requests.Session] = []
        self._session = self._new_session()
        self._local.session = self._session

    def _new_session(self) -> requests.Session:
        session = requests.Session()
        adapter = HTTPAdapter(pool_connections=4, pool_maxsize=4)
        session.mount("https://", adapter)
        session.mount("http://", adapter)
        with self._lock:
            self._sessions.append(session)
        return session

    def _thread_session(self) -> requests.Session:
        session = getattr(self._local, "session", None)
        if session is None:
            session = self._new_session()
            self._local.session = session
        return session

    def _send_once(
        self, post, session: requests.Session | None, body: dict, headers: dict, timeout: tuple[int, int],
        *, stream: bool = False,
    ):
        options = {"stream": True} if stream else {}
        try:
            return post(
                self.base_url + "/chat/completions",
                json=body,
                headers=headers,
                timeout=timeout,
                allow_redirects=False,
                **options,
            )
        except requests.ConnectionError:
            if session is None:
                raise
            # Only close this thread's own pooled connections; never disrupt sibling workers.
            session.close()
            return session.post(
                self.base_url + "/chat/completions",
                json=body,
                headers=headers,
                timeout=timeout,
                allow_redirects=False,
                **options,
            )

    def _post(
        self, payload: dict, *, timeout: tuple[int, int], expect_json: bool = False,
        retry_transient: bool = False, cancel: threading.Event | None = None,
        stream: bool = False,
    ):
        headers = {"Content-Type": "application/json"}
        if self._token:
            headers["Authorization"] = "Bearer " + self._token
        use_session = requests.post is _DEFAULT_POST
        session = self._thread_session() if use_session else None
        post = session.post if session is not None else requests.post
        with self._lock:
            disable_thinking = self._disable_thinking
            use_json_object = expect_json and self._use_json_object
        body = dict(payload)
        if disable_thinking:
            body["enable_thinking"] = False
        if use_json_object:
            body["response_format"] = {"type": "json_object"}
        started = time.monotonic()
        active_body = body
        if cancel is not None and cancel.is_set():
            raise ProviderError("Generation was cancelled", code="cancelled", retryable=False)
        response = self._send_once(post, session, active_body, headers, timeout, stream=stream)
        if response.status_code == 400 and (disable_thinking or use_json_object):
            # Thinking-only or legacy models may reject enable_thinking or response_format.
            _close_response(response)
            with self._lock:
                self._disable_thinking = False
                if use_json_object:
                    self._use_json_object = False
            active_body = payload
            response = self._send_once(post, session, active_body, headers, timeout, stream=stream)
        if retry_transient:
            attempt = 0
            while (response.status_code in _TRANSIENT_STATUSES or stream and 500 <= response.status_code < 600
                   ) and attempt < len(_RETRY_DELAYS):
                delay = _retry_delay(response, attempt)
                if time.monotonic() - started + delay >= timeout[1]:
                    break
                _close_response(response)
                if cancel is not None:
                    if cancel.wait(delay):
                        raise ProviderError("Generation was cancelled", code="cancelled", retryable=False)
                else:
                    _sleep(delay)
                response = self._send_once(post, session, active_body, headers, timeout, stream=stream)
                attempt += 1
        return response

    def generate(
        self, prompt: str, schema: dict, *, timeout_seconds: int, cancel: threading.Event | None = None,
    ) -> dict:
        system_prompt = schema_system_prompt(prompt, schema)
        try:
            response = self._post(
                {
                    "model": self.model,
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": prompt},
                    ],
                },
                timeout=(15, timeout_seconds),
                expect_json=True,
                retry_transient=True,
                cancel=cancel,
            )
        except requests.Timeout as exc:
            raise ProviderError(f"The API request timed out ({timeout_seconds} seconds). Check the network or increase the timeout", code="model_timeout") from exc
        except requests.RequestException as exc:
            raise ProviderError("The API network request failed. Check the Base URL and network connection", code="network_error") from exc

        try:
            if 300 <= response.status_code < 400:
                raise ProviderError("The API returned a redirect; check the Base URL. It was not followed for security reasons", code="configuration_invalid", retryable=False, action="settings")
            if response.status_code >= 400:
                raise _http_failure(response.status_code)
            try:
                envelope = response.json()
                choice = envelope["choices"][0]["message"]["content"]
                if not isinstance(choice, str):
                    raise TypeError("content must be a string")
                text = choice.strip()
                fence = chr(96) * 3
                if text.startswith(fence) and text.endswith(fence) and len(text) >= 6:
                    inner = text[len(fence):-len(fence)]
                    if "\n" in inner:
                        first_line, rest = inner.split("\n", 1)
                        text = rest.strip() if not first_line.strip().startswith("{") else inner.strip()
                    else:
                        text = inner.strip()
                result = json.loads(text)
            except (ValueError, KeyError, IndexError, TypeError) as exc:
                raise ProviderError("The API did not return valid structured JSON. Check that the model supports instruction following", code="model_output_invalid") from exc
            if not isinstance(result, dict):
                raise ProviderError("The API output must be a JSON object", code="model_output_invalid")
            return result
        finally:
            _close_response(response)

    def chat(
        self, prompt: str, *, timeout_seconds: int, capability: ChatCapability = "article",
        cancel: threading.Event | None = None,
    ) -> str:
        try:
            response = self._post(
                {"model": self.model, "messages": [{"role": "user", "content": prompt}]},
                timeout=(15, timeout_seconds), retry_transient=True, cancel=cancel,
            )
        except requests.Timeout as exc:
            raise ProviderError(f"The API request timed out ({timeout_seconds} seconds). Check the network or increase the timeout", code="model_timeout") from exc
        except requests.RequestException as exc:
            raise ProviderError("The API network request failed. Check the Base URL and network connection", code="network_error") from exc

        try:
            if 300 <= response.status_code < 400:
                raise ProviderError("The API returned a redirect; check the Base URL. It was not followed for security reasons", code="configuration_invalid", retryable=False, action="settings")
            if response.status_code >= 400:
                raise _http_failure(response.status_code)
            try:
                answer = response.json()["choices"][0]["message"]["content"]
            except (ValueError, KeyError, IndexError, TypeError):
                answer = None
            if not isinstance(answer, str) or not answer.strip():
                raise ProviderError("The API did not return a text answer. Check the model settings", code="model_output_invalid")
            return answer.strip()
        finally:
            _close_response(response)

    def chat_stream(
        self, prompt: str, *, timeout_seconds: int, on_delta: Callable[[str], None],
        capability: ChatCapability = "article", cancel: threading.Event | None = None,
    ) -> str:
        def check_cancel() -> None:
            if cancel is not None and cancel.is_set():
                raise ProviderError("Generation was cancelled", code="cancelled", retryable=False)

        try:
            response = self._post(
                {"model": self.model, "messages": [{"role": "user", "content": prompt}], "stream": True},
                timeout=(15, timeout_seconds), retry_transient=True, cancel=cancel, stream=True,
            )
            try:
                check_cancel()
                if 300 <= response.status_code < 400:
                    raise ProviderError("The API returned a redirect; check the Base URL. It was not followed for security reasons", code="configuration_invalid", retryable=False, action="settings")
                if response.status_code >= 400:
                    raise _http_failure(response.status_code)
                if response.headers.get("Content-Type", "").partition(";")[0].strip().lower() == "text/event-stream":
                    response.encoding = "utf-8"
                    chunks = []
                    # Avoid requests' default 512-byte buffering on non-chunked SSE responses.
                    for line in response.iter_lines(chunk_size=1, decode_unicode=True):
                        check_cancel()
                        if not line.startswith("data:"):
                            continue
                        payload = line[5:].strip()
                        if payload == "[DONE]":
                            break
                        try:
                            envelope = json.loads(payload)
                            if envelope.get("error"):
                                raise ProviderError("The API did not return a text answer. Check the model settings", code="model_output_invalid")
                            chunk = envelope["choices"][0].get("delta", {}).get("content")
                        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
                            continue
                        if isinstance(chunk, str) and chunk:
                            on_delta(chunk)
                            chunks.append(chunk)
                            check_cancel()
                    answer = "".join(chunks)
                else:
                    try:
                        answer = response.json()["choices"][0]["message"]["content"]
                    except (ValueError, KeyError, IndexError, TypeError):
                        answer = None
                check_cancel()
                if not isinstance(answer, str) or not answer.strip():
                    raise ProviderError("The API did not return a text answer. Check the model settings", code="model_output_invalid")
                return answer.strip()
            finally:
                _close_response(response)
        except requests.Timeout as exc:
            raise ProviderError(f"The API request timed out ({timeout_seconds} seconds). Check the network or increase the timeout", code="model_timeout") from exc
        except requests.RequestException as exc:
            check_cancel()
            raise ProviderError("The API network request failed. Check the Base URL and network connection", code="network_error") from exc

    def test_connection(self, *, timeout_seconds: int = 30) -> None:
        """Test the configured model via one inexpensive Chat Completions request.

        This tests the actual chosen model and credential, not just a TCP connection.
        Some providers charge for this small request.
        """
        try:
            response = self._post(
                {
                    "model": self.model,
                    "messages": [{"role": "user", "content": "Reply with OK."}],
                    "max_tokens": 32,
                    "stream": False,
                },
                timeout=(10, timeout_seconds),
            )
        except requests.Timeout as exc:
            raise ProviderError("The model connection test timed out. Check the network or service status", code="model_timeout") from exc
        except requests.RequestException as exc:
            raise ProviderError("Could not connect to the API service. Check the Base URL and network", code="network_error") from exc
        try:
            if 300 <= response.status_code < 400:
                raise ProviderError("The API returned a redirect; the request was not continued to protect the Token", code="configuration_invalid", retryable=False, action="settings")
            if response.status_code == 401:
                raise ProviderError("Authentication failed (401). Check the API Token", code="authentication_failed", retryable=False, action="settings")
            if response.status_code == 403:
                raise ProviderError("Access denied (403). Check the model permissions", code="permission_denied", retryable=False, action="settings")
            if response.status_code == 404:
                raise ProviderError("The endpoint does not exist (404). Check whether the Base URL points to the compatible-mode /v1", code="configuration_invalid", retryable=False, action="settings")
            if response.status_code == 429:
                raise ProviderError("Too many requests or insufficient quota (429)", code="rate_or_quota_limited", retryable=True, action="settings")
            if response.status_code >= 500:
                raise ProviderError(f"Model connection failed: HTTP {response.status_code} (check the model ID and provider settings)", code="service_unavailable")
            if response.status_code >= 400:
                raise ProviderError(f"Model connection failed: HTTP {response.status_code} (check the model ID and provider settings)", code="configuration_invalid", retryable=False, action="settings")
            try:
                value = response.json()
                if not isinstance(value.get("choices"), list) or not value["choices"]:
                    raise ValueError("missing choices")
                if not isinstance(value["choices"][0].get("message"), dict):
                    raise ValueError("missing message")
            except (ValueError, TypeError, IndexError, AttributeError) as exc:
                raise ProviderError("The server responded but did not return a Chat Completions-compatible result", code="model_output_invalid") from exc
        finally:
            _close_response(response)
