"""Optional AI enrichment. The transcript extractor never imports providers."""

__all__ = ["NoteDocument", "NoteAnalysis", "enrich"]


def __getattr__(name: str):
    if name in ("NoteDocument", "NoteAnalysis"):
        from . import models
        return getattr(models, name)
    if name == "enrich":
        from .pipeline import enrich
        return enrich
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
