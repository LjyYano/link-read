"""LinkRead: structured transcripts as a reusable, versioned data layer."""

__all__ = ["SourceInfo", "TranscriptDocument", "TranscriptSegment", "extract"]
__version__ = "0.3.2"


def __getattr__(name: str):
    if name in ("SourceInfo", "TranscriptDocument", "TranscriptSegment"):
        from . import models
        return getattr(models, name)
    if name == "extract":
        from .pipeline import extract
        return extract
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
