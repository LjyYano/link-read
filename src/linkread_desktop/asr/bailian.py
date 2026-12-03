"""Paraformer file transcription over documented DashScope REST APIs.

Only the API host receives the Token. OSS upload/result requests never receive
Authorization. Temporary OSS objects expire on the provider side after 48 h;
this is a low-volume desktop/testing transport, not a production OSS service.
"""
import io
import json
import re
from threading import Event
import time
from pathlib import Path
from uuid import uuid4
from urllib.parse import urlsplit

import requests

from ..models import TranscriptSegment
from ..progress import ProgressCallback, report
from ..errors import error_operation
from ..storage import write_text
from .config import AsrConfig, AsrError, api_root

class AsrHttpError(AsrError):
    def __init__(self, message: str, status: int):
        if status in {401, 403}:
            code, retryable, action = ("authentication_failed" if status == 401 else "permission_denied"), False, "settings"
        elif status == 429:
            code, retryable, action = "rate_or_quota_limited", True, "settings"
        elif status >= 500:
            code, retryable, action = "service_unavailable", True, "retry"
        else:
            code, retryable, action = "configuration_invalid", False, "settings"
        super().__init__(message, code=code, retryable=retryable, action=action)
        self.status = status


class AsrTaskFailed(AsrError):
    default_code = "asr_task_failed"
    default_retryable = True
    default_action = "retry"


MAX_AUDIO_BYTES = 200 * 1024 * 1024
MAX_ASR_JSON_BYTES = 64 * 1024 * 1024
TEST_AUDIO = "https://dashscope.oss-cn-beijing.aliyuncs.com/samples/audio/paraformer/hello_world_female2.wav"


def oss_https(url: str) -> str:
    p = urlsplit(url)
    if (p.scheme != "https" or p.username or p.password or p.port
            or not re.fullmatch(r"[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com", p.hostname or "")
            or "-internal." in (p.hostname or "")):
        raise AsrError("Model Studio returned an unexpected storage address. The request was stopped")
    return url


def segments_from_result(data: dict, *, allow_empty: bool = False) -> list[TranscriptSegment]:
    """Use service sentence timestamps across all non-empty channels."""
    segments = []
    try:
        tracks = data["transcripts"]
        if not isinstance(tracks, list):
            raise ValueError()
        for track in tracks:
            if not isinstance(track, dict):
                raise ValueError()
            for sentence in track.get("sentences", []):
                text = sentence["text"]
                if not isinstance(text, str) or not text.strip():
                    continue
                a, b = sentence["begin_time"], sentence["end_time"]
                if type(a) is not int or type(b) is not int:
                    raise ValueError()
                segments.append(TranscriptSegment(start_ms=a, end_ms=b, text=text))
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise AsrError("Speech recognition returned invalid sentence timestamps") from exc
    if not segments and not allow_empty:
        raise AsrError("Speech recognition returned no usable sentences; there may be no speech or the audio format is unsupported")
    return sorted(segments, key=lambda x: (x.start_ms, x.end_ms if x.end_ms is not None else x.start_ms))


class MultipartBody:
    """Stream form fields + audio with a known length, without loading it in RAM."""
    def __init__(self, fields: dict, path: Path):
        boundary = "linkread-" + uuid4().hex
        self.content_type = "multipart/form-data; boundary=" + boundary
        parts = []
        for key, value in fields.items():
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode())
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio{path.suffix}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode())
        first = b"".join(parts)
        end = f"\r\n--{boundary}--\r\n".encode()
        self.length = len(first) + path.stat().st_size + len(end)
        self.streams = [io.BytesIO(first), path.open("rb"), io.BytesIO(end)]
        self.index = 0

    def __len__(self):
        return self.length

    def read(self, size=65536):
        if size is None or size < 0:
            size = 65536
        out = bytearray()
        while len(out) < size and self.index < len(self.streams):
            chunk = self.streams[self.index].read(size - len(out))
            if chunk:
                out.extend(chunk)
            else:
                self.index += 1
        return bytes(out)

    def close(self):
        for stream in self.streams:
            stream.close()


class BailianAsr:
    def __init__(self, config: AsrConfig, *, session=None):
        self.config = config
        self.token = config.credential()
        self.base = api_root(config.base_url)
        self.http = session or requests.Session()

    def _request(self, method: str, url: str, *, authorized=True, **kwargs):
        headers = dict(kwargs.pop("headers", {}))
        if authorized:
            headers["Authorization"] = "Bearer " + self.token
        try:
            response = self.http.request(method, url, headers=headers, timeout=(10, 60),
                                         allow_redirects=False, **kwargs)
        except requests.RequestException as exc:
            raise AsrError("The speech service network request failed. Check the network and try again", code="network_error", retryable=True, action="retry") from exc
        if not 200 <= response.status_code < 300:
            status = response.status_code
            messages = {401: "The speech recognition Token is invalid", 403: "No permission to access the speech model",
                        429: "Speech recognition quota is insufficient or requests are too frequent"}
            response.close()
            raise AsrHttpError(messages.get(status, f"The speech service returned HTTP {status}. Check the ASR settings"), status)
        return response

    def _json(self, method: str, url: str, **kwargs) -> dict:
        response = self._request(method, url, **kwargs)
        try:
            headers = getattr(response, "headers", None)
            if headers and hasattr(headers, "get"):
                raw_length = headers.get("Content-Length")
                if isinstance(raw_length, str) and raw_length.strip().isdigit() and int(raw_length.strip()) > MAX_ASR_JSON_BYTES:
                    raise AsrError("The speech recognition result exceeds the size limit. Reading stopped")
            if isinstance(response, requests.Response):
                chunks: list[bytes] = []
                total = 0
                for chunk in response.iter_content(chunk_size=65536):
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > MAX_ASR_JSON_BYTES:
                        raise AsrError("The speech recognition result exceeds the size limit. Reading stopped")
                    chunks.append(chunk)
                data = json.loads(b"".join(chunks).decode("utf-8"))
            else:
                data = response.json()
            if not isinstance(data, dict):
                raise ValueError()
            return data
        except AsrError:
            raise
        except (ValueError, UnicodeError) as exc:
            raise AsrError("The speech service did not return valid JSON") from exc
        finally:
            response.close()

    @error_operation("upload")
    def upload(self, audio: Path, progress=None) -> str:
        if not 0 < audio.stat().st_size <= MAX_AUDIO_BYTES:
            raise AsrError("The audio is empty or exceeds the current 200 MB upload limit")
        report(progress, "asr_upload", "Uploading audio to Model Studio temporary storage")
        upload_root = (
            "https://dashscope-intl.aliyuncs.com/api/v1"
            if urlsplit(self.base).hostname == "dashscope-intl.aliyuncs.com"
            else "https://dashscope.aliyuncs.com/api/v1"
        )
        policy = self._json("GET", upload_root + "/uploads",
                            params={"action": "getPolicy", "model": self.config.model}).get("data", {})
        try:
            host = oss_https(policy["upload_host"])
            limit = float(policy.get("max_file_size_mb", 1024)) * 1024 * 1024
            if audio.stat().st_size > limit:
                raise AsrError("The audio exceeds this model's upload size limit")
            key = policy["upload_dir"].rstrip("/") + "/" + uuid4().hex + audio.suffix
            fields = {"OSSAccessKeyId": policy["oss_access_key_id"], "Signature": policy["signature"],
                      "policy": policy["policy"], "x-oss-object-acl": policy["x_oss_object_acl"],
                      "x-oss-forbid-overwrite": policy["x_oss_forbid_overwrite"],
                      "key": key, "success_action_status": "200"}
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            raise AsrError("The speech service returned an invalid upload credential") from exc
        body = MultipartBody(fields, audio)
        try:
            self._request("POST", host, authorized=False, data=body,
                          headers={"Content-Type": body.content_type, "Content-Length": str(len(body))}).close()
        finally:
            body.close()
        report(progress, "asr_upload_done", "Audio upload complete")
        return "oss://" + key

    @error_operation("asr")
    def submit(self, audio_url: str) -> str:
        value = self._json("POST", self.base + "/services/audio/asr/transcription",
                           headers={"X-DashScope-Async": "enable", "X-DashScope-OssResourceResolve": "enable"},
                           json={"model": self.config.model, "input": {"file_urls": [audio_url]},
                                 "parameters": {"channel_id": [0, 1], "disfluency_removal_enabled": False,
                                                "timestamp_alignment_enabled": True}})
        task_id = value.get("output", {}).get("task_id")
        if not isinstance(task_id, str) or not re.fullmatch(r"[A-Za-z0-9-]{8,100}", task_id):
            raise AsrError("The speech service returned no task ID. Check the model and Token permissions")
        return task_id

    @error_operation("asr")
    def wait(self, task_id: str, *, progress=None, timeout=1800, poll_seconds=5, cancel: Event | None = None) -> dict:
        deadline = time.monotonic() + timeout
        if not re.fullmatch(r"[A-Za-z0-9-]{8,100}", task_id):
            raise AsrError("The cached speech task ID is invalid")
        transient_errors = 0
        while time.monotonic() < deadline:
            if cancel is not None and cancel.is_set():
                raise AsrError("Generation was cancelled", code="cancelled")
            try:
                output = self._json("GET", self.base + "/tasks/" + task_id).get("output", {})
                if not isinstance(output, dict):
                    raise AsrError("The speech service returned no valid task status")
                status = output.get("task_status")
                if status == "SUCCEEDED":
                    results = output.get("results", [])
                    if not isinstance(results, list) or len(results) != 1 or not isinstance(results[0], dict) or results[0].get("subtask_status") != "SUCCEEDED":
                        raise AsrTaskFailed("Transcribing the audio file failed. Check that the audio is complete and accessible")
                    url = oss_https(results[0].get("transcription_url", ""))
                    report(progress, "asr_result", "Transcription complete. Reading the recognized result with timestamps")
                    return self._json("GET", url, authorized=False)
                transient_errors = 0
            except AsrError as exc:
                if not exc.retryable or isinstance(exc, AsrTaskFailed) or transient_errors >= 5:
                    raise
                transient_errors += 1
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                delay = min(remaining, float(poll_seconds) * min(3, transient_errors))
                if cancel is not None:
                    if cancel.wait(delay):
                        raise AsrError("Generation was cancelled", code="cancelled")
                else:
                    time.sleep(delay)
                continue
            if status not in {"PENDING", "RUNNING"}:
                raise AsrTaskFailed("The speech recognition job failed or expired. Retrying again will resubmit the transcription")
            report(progress, "asr_wait", "Speech recognition job queued" if status == "PENDING" else "Speech recognition is running. Waiting for the complete result from Model Studio")
            if cancel is not None:
                if cancel.wait(poll_seconds):
                    raise AsrError("Generation was cancelled", code="cancelled")
            else:
                time.sleep(poll_seconds)
        raise AsrError("Waiting for speech recognition timed out. The cloud job was kept; retrying continues polling it without a new billed submission", code="asr_wait_timeout", retryable=True, action="retry")

    @error_operation("asr")
    def transcribe(
        self, audio: Path, state_file: Path, *, progress=None, allow_empty=False, cancel: Event | None = None,
    ) -> list[TranscriptSegment]:
        state = json.loads(state_file.read_text(encoding="utf-8")) if state_file.is_file() else {}
        task = state.get("task_id")
        if task:
            report(progress, "asr_resume", "Continuing to poll the submitted speech job without uploading again")
        else:
            if state.get("submitting"):
                raise AsrError("The previous speech job submission was not confirmed, so processing stopped to avoid duplicate charges. Check the job in the Model Studio console, then clear the ASR cache for this task", code="asr_submission_unknown")
            remote = state.get("audio_url")
            if not remote or time.time() - state.get("uploaded_at", 0) > 46 * 3600:
                remote = self.upload(audio, progress)
                state = {"audio_url": remote, "uploaded_at": time.time()}
                write_text(state_file, json.dumps(state))
            # A timeout during POST is ambiguous; do not automatically POST again.
            state["submitting"] = True
            write_text(state_file, json.dumps(state))
            report(progress, "asr_submit", "Submitting the speech recognition job")
            try:
                task = self.submit(remote)
            except AsrHttpError as exc:
                # Explicit 4xx rejection creates no task. A fresh user retry is safe.
                if 400 <= exc.status < 500:
                    state["submitting"] = False
                    write_text(state_file, json.dumps(state))
                else:
                    exc.code, exc.retryable, exc.action = "asr_submission_unknown", False, "details"
                raise
            except AsrError as exc:
                raise AsrError("The speech job submission was not confirmed. The record was kept to avoid duplicate charges; check the cloud job first",
                               code="asr_submission_unknown") from exc
            state.update(task_id=task, submitting=False)
            write_text(state_file, json.dumps(state))
        try:
            result = self.wait(task, progress=progress, cancel=cancel)
        except AsrTaskFailed:
            # Do not loop/resubmit automatically. A later explicit Retry may do so.
            state.pop("task_id", None)
            state["submitting"] = False
            write_text(state_file, json.dumps(state))
            raise
        segments = segments_from_result(result, allow_empty=allow_empty)
        report(progress, "asr_done", f"Speech recognition complete: {len(segments)} sentences")
        return segments

    def test_connection(self):
        # Official ~4 s spoken sample, not the user's audio. This incurs a small ASR charge.
        task = self.submit(TEST_AUDIO)
        return segments_from_result(self.wait(task, timeout=90, poll_seconds=3))
