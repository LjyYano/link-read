from dataclasses import dataclass, field
import os
from urllib.parse import urlsplit

from ..errors import LinkReadError


class AsrError(LinkReadError):
    default_code = "asr_failed"


def api_root(value: str) -> str:
    value = value.strip().rstrip("/")
    p = urlsplit(value)
    host = p.hostname or ""
    if (p.scheme != "https" or p.username or p.password or p.port or p.query or p.fragment
            or p.path != "/api/v1"
            or not (host in {"dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"}
                    or host.endswith(".cn-beijing.maas.aliyuncs.com"))):
        raise AsrError("The ASR URL must be the native Model Studio /api/v1 address, not a chat-compatible endpoint", code="configuration_invalid", stage="setup", action="settings")
    return value


@dataclass(frozen=True)
class AsrConfig:
    base_url: str = "https://dashscope.aliyuncs.com/api/v1"
    model: str = "paraformer-v2"
    max_minutes: int = 120
    chunk_minutes: int = 5
    token: str | None = field(default=None, repr=False)
    ffmpeg_path: str = ""

    def credential(self) -> str:
        api_root(self.base_url)
        if self.model != "paraformer-v2":
            raise AsrError("The file transcription adapter supports paraformer-v2", code="configuration_invalid", stage="setup", action="settings")
        if not 1 <= self.max_minutes <= 720:
            raise AsrError("The maximum transcription length per run must be between 1 and 720 minutes", code="configuration_invalid", stage="setup", action="settings")
        if type(self.chunk_minutes) is not int or self.chunk_minutes not in {0, 5, 10, 15}:
            raise AsrError("The transcription segment length must be 5, 10, or 15 minutes, or 0 (whole file)", code="configuration_invalid", stage="setup", action="settings")
        value = self.token if self.token is not None else os.environ.get("LINKREAD_ASR_TOKEN", "")
        if not value or len(value) > 8192 or any(ord(c) < 32 for c in value):
            raise AsrError("No usable subtitles are available. Configure the speech recognition Token in Settings first", code="authentication_missing", stage="setup", action="settings")
        return value
