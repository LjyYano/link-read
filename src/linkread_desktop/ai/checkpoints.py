"""Bounded model calls and validated, source-specific batch checkpoints."""
from collections import deque
from collections.abc import Callable
from hashlib import sha256
import json
from pathlib import Path
from threading import Condition
import time

from ..errors import ConstraintError, LinkReadError, error_context
from ..progress import RequestStatus, report
from ..storage import write_text


def provider_identity(provider):
    identity = {"provider": getattr(provider, "name", "codex"),
                "model": getattr(provider, "model", None),
                "endpoint": getattr(provider, "base_url", None),
                "executable": getattr(provider, "executable", None)}
    effort = getattr(provider, "reasoning_effort", None)
    if effort:
        identity["reasoning_effort"] = effort
    return identity


class RunProvider:
    """A fair concurrency budget shared by all stages, plus content-free metrics."""
    def __init__(self, provider, limit=4, *, progress=None):
        if not 1 <= limit <= 4:
            raise LinkReadError("--jobs must be between 1 and 4")
        self.provider = provider
        self.name = getattr(provider, "name", "codex")
        self.limit = limit
        self.condition = Condition()
        self._waiting = deque()
        self._active = 0
        self._validating = self._completed = self._sequence = self._request_id = 0
        self.progress = progress
        self.calls, self.cache_hits, self.model_seconds = 0, 0, 0.0
        self.peak_concurrency = 0
        self.queue_seconds = self.longest_model_seconds = 0.0
        self.prompt_chars = self.max_prompt_chars = 0
        self.output_chars = self.max_output_chars = 0
        self.identity = provider_identity(provider)

    def generate(self, prompt, schema, *, timeout_seconds):
        return self.execute(prompt, schema, lambda value: value, timeout_seconds=timeout_seconds)

    def _event(self, request_id, stage, phase, *, message=None):
        """Called under the condition so snapshots and sequence share one order."""
        self._sequence += 1
        messages = {"queued": "Waiting for an available model slot", "running": "Model request running",
                    "received": "Model response received", "validating": "Validating the model response",
                    "complete": "Model response validated", "cache": "Reused a validated model response",
                    "failed": "Model request failed"}
        report(self.progress, {"analysis": "ai_request", "polish": "polish_request",
                               "publication": "publication_request", "translation": "translation_request"}.get(stage, "model_request"),
               message or messages[phase], request=RequestStatus(
                   sequence=self._sequence, id=f"request-{request_id}", stage=stage, phase=phase,
                   active=self._active, queued=len(self._waiting), validating=self._validating,
                   completed=self._completed, cacheHits=self.cache_hits))

    def execute(self, prompt, schema, validate, *, timeout_seconds, stage=None, cancel=None):
        queued = time.monotonic()
        ticket = object()
        with self.condition:
            self._request_id += 1
            request_id = self._request_id
            self._waiting.append(ticket)
            self._event(request_id, stage, "queued")
            self.condition.notify_all()
            # FIFO admission stops a busy proofreading executor from repeatedly
            # taking slots before already-queued analysis/publication requests.
            try:
                while not (self._waiting[0] is ticket and self._active < self.limit):
                    if cancel is not None and cancel.is_set():
                        raise LinkReadError("Generation was cancelled", code="cancelled")
                    self.condition.wait(timeout=0.5 if cancel is not None else None)
            except BaseException:
                self._waiting.remove(ticket)
                self.condition.notify_all()
                raise
            self._waiting.popleft()
            self._active += 1
            self.peak_concurrency = max(self.peak_concurrency, self._active)
            started = time.monotonic()
            self.queue_seconds += started - queued
            self.prompt_chars += len(prompt)
            self.max_prompt_chars = max(self.max_prompt_chars, len(prompt))
            self._event(request_id, stage, "running")
            self.condition.notify_all()
        output_chars = 0
        try:
            if cancel is not None and cancel.is_set():
                raise LinkReadError("Generation was cancelled", code="cancelled")
            with error_context(stage):
                extra = {}
                configured_effort = getattr(self.provider, "reasoning_effort", None)
                if (stage in {"polish", "translation"}
                        and not configured_effort
                        and getattr(self.provider, "supports_reasoning_effort", False)):
                    extra["reasoning_effort"] = "low"
                if cancel is not None and getattr(self.provider, "supports_cancel", False):
                    extra["cancel"] = cancel
                payload = self.provider.generate(prompt, schema, timeout_seconds=timeout_seconds, **extra)
            # Count only characters; never persist prompts, model text or tokens.
            try:
                output_chars = len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
            except (TypeError, ValueError):
                pass  # Validation, rather than telemetry, owns malformed output.
        except BaseException:
            with self.condition:
                self._active -= 1
                self._event(request_id, stage, "failed")
                self.condition.notify_all()
            raise
        else:
            with self.condition:
                self._active -= 1
                self._event(request_id, stage, "received")
                self._validating += 1
                self._event(request_id, stage, "validating")
                self.condition.notify_all()
        finally:
            elapsed = time.monotonic() - started
            with self.condition:
                self.calls += 1
                self.model_seconds += elapsed
                self.longest_model_seconds = max(self.longest_model_seconds, elapsed)
                self.output_chars += output_chars
                self.max_output_chars = max(self.max_output_chars, output_chars)
        try:
            with error_context(stage):
                result = validate(payload)
        except BaseException as exc:
            with self.condition:
                self._validating -= 1
                message = str(exc) if isinstance(exc, ConstraintError) else "Response did not match original wording or schema"
                self._event(request_id, stage, "failed", message=message)
            raise
        with self.condition:
            self._validating -= 1
            self._completed += 1
            self._event(request_id, stage, "complete")
        return result

    def cache_hit(self, stage=None):
        with self.condition:
            self.cache_hits += 1
            self._request_id += 1
            self._event(self._request_id, stage, "cache")


def validated_call(
    provider, prompt, schema, validate, *, timeout_seconds, cache_dir=None, stage=None, cancel=None,
    cache_key_prompt=None, cache_fallbacks: tuple[tuple[str, dict, Callable], ...] = (),
    recover: Callable[[ConstraintError], dict] | None = None,
):
    """Never cache unverified model output; always revalidate stored checkpoints."""
    if cancel is not None and cancel.is_set():
        raise LinkReadError("Generation was cancelled", code="cancelled")
    path = None
    if cache_dir is not None:
        identity = getattr(provider, "identity", provider_identity(provider))
        folder = Path(cache_dir)
        if folder.is_symlink():
            raise LinkReadError("The model batch cache cannot be a symbolic link")
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)

        def checkpoint_path(key_prompt: str, key_schema: dict) -> Path:
            fingerprint = sha256(json.dumps(["validated-v1", identity, key_prompt, key_schema],
                                            ensure_ascii=False, sort_keys=True).encode()).hexdigest()
            return folder / (fingerprint + ".json")

        path = checkpoint_path(prompt if cache_key_prompt is None else cache_key_prompt, schema)
        if path.is_symlink():
            raise LinkReadError("The model batch cache cannot be a symbolic link")
        candidates = [(path, validate)]
        for legacy_prompt, legacy_schema, legacy_validate in cache_fallbacks:
            legacy_path = checkpoint_path(legacy_prompt, legacy_schema)
            if not legacy_path.is_symlink():
                candidates.append((legacy_path, legacy_validate))
        for candidate, validate_cached in candidates:
            if not candidate.is_file() or candidate.stat().st_size >= 8 * 1024**2:
                continue
            try:
                payload = json.loads(candidate.read_text(encoding="utf-8"))
                result = validate_cached(payload)
                if isinstance(provider, RunProvider):
                    provider.cache_hit(stage)
                return result
            except (ValueError, TypeError, KeyError):
                # Interrupted/corrupt/invalid checkpoints are not trusted.
                pass
    payload = None
    def checked(value):
        nonlocal payload
        result = validate(value)
        payload = value
        return result
    with error_context(stage):
        try:
            if isinstance(provider, RunProvider):
                result = provider.execute(prompt, schema, checked, timeout_seconds=timeout_seconds, stage=stage, cancel=cancel)
            else:
                extra = {"cancel": cancel} if cancel is not None and getattr(provider, "supports_cancel", False) else {}
                result = checked(provider.generate(prompt, schema, timeout_seconds=timeout_seconds, **extra))
        except ConstraintError as error:
            if recover is None:
                raise
            result = checked(recover(error))
    if path is not None:
        write_text(path, json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    return result
