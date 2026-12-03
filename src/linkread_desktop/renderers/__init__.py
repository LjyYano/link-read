"""Deterministic, offline-capable outputs for TranscriptDocument v1.0."""

__all__ = ["render_html", "render_markdown"]


def __getattr__(name: str):
    if name == "render_html":
        from .html import render_html
        return render_html
    if name == "render_markdown":
        from .markdown import render_markdown
        return render_markdown
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
