"""Generate and resume desktop articles without depending on the public CLI."""

import json
import time
from concurrent.futures import ThreadPoolExecutor
from os.path import relpath
from pathlib import Path
from threading import Event, Thread
from urllib.parse import quote

from .ai.checkpoints import RunProvider
from .ai.early_reading import reading_seed, attach_reading
from .ai.models import NoteDocument
from .ai.pipeline import enrich
from .ai.polish import polish_reading
from .ai.provider import StructuredProvider
from .ai.publication import complete_extras
from .archive_manifest import write_manifest
from .asr.config import AsrConfig
from .covers import cover_candidates, cover_source, display_thumbnail, download_cover, find_local_cover
from .errors import LinkReadError, error_context
from .models import TranscriptDocument
from .pipeline import extract as extract_document
from .pipeline import video_source_key
from .progress import ProgressCallback, report
from .renderers.catalog import save_catalog
from .renderers.extras import load_extras, save_missing_extras
from .renderers.html import render_html
from .renderers.overview import note_overview
from .renderers.site import article_metadata, build_site, load_document
from .storage import write_text
from .translation import LANGUAGE_NAMES, PageLanguage, load_edition, needs_translation, page_locale, prepare_edition, source_language
from .workspace import find_workspace, keep_transcript, load_saved_transcript, workspace_dir


def _save_json(document, target: Path) -> None:
    """Write only complete, schema-validated output. Never modify the source."""
    write_text(target, document.model_dump_json(indent=2, exclude_none=True) + "\n")


def _run_input(
    source: str, library: Path, output: Path | None, progress: ProgressCallback | None, auth_options: dict,
) -> tuple[Path, TranscriptDocument, bool]:
    key = video_source_key(source)
    folder = output or (find_workspace(library, key) if key else None)
    if folder and key and (not any(k.startswith("cookies") for k in auth_options) or key.startswith("youtube-")):
        target = folder / "transcript.json"
        if target.exists() or target.is_symlink():
            return folder, load_saved_transcript(target, key), True
    raw = extract_document(source, progress=progress, **auth_options)
    folder = folder or workspace_dir(library, raw)
    document, reused = keep_transcript(folder / "transcript.json", raw)
    return folder, document, reused


def _run_note(
    folder: Path, raw: TranscriptDocument, *, allow_corrupt_replace: bool = False,
) -> tuple[Path, NoteDocument | None]:
    note_path = folder / "note.json"
    candidates = []
    for path in (folder / "note-polished.json", note_path):
        if path.exists() or path.is_symlink():
            if path.is_symlink() or not path.is_file():
                raise LinkReadError(f"The notes path is unavailable: {path}")
            try:
                note = load_document(path)
                if not isinstance(note, NoteDocument) or note.transcript != raw:
                    raise LinkReadError(f"The saved notes do not match the original subtitles: {path}")
            except LinkReadError:
                if allow_corrupt_replace:
                    continue
                raise
            candidates.append((path, note))
    if candidates:
        return max(candidates, key=lambda candidate: len(candidate[1].analysis.reading_paragraphs))
    return note_path, None


def _output_language(raw: TranscriptDocument, page_language: PageLanguage) -> str | None:
    if page_language != "original":
        return LANGUAGE_NAMES[page_language]
    source = source_language(raw)
    if source:
        if source.split("-")[0] == "en":
            return LANGUAGE_NAMES["en"]
        return None
    sample = "".join(cue.text for cue in raw.segments[:40])[:3000]
    han = sum(1 for ch in sample if "\u3400" <= ch <= "\u9fff")
    other = any("\u3040" <= ch <= "\u30ff" or "\uac00" <= ch <= "\ud7af" for ch in sample)
    latin = sum(1 for ch in sample if "A" <= ch <= "Z" or "a" <= ch <= "z")
    if latin >= 20 and latin > han * 3 and not other:
        return LANGUAGE_NAMES["en"]
    return None


def generate_article(
    source: str, agent: StructuredProvider, *, library: Path, output: Path | None = None,
    site: Path | None = None, progress: ProgressCallback | None = None,
    max_chars: int | None = None, timeout: int = 300, jobs: int = 4, polish: bool = True,
    cookies_from_browser: str | None = None, cookies_file: Path | None = None,
    asr: AsrConfig | None = None, asr_cache_dir: Path | None = None, page_language: PageLanguage = "original",
    cancel: Event | None = None, allow_corrupt_replace: bool = False,
) -> Path:
    """Reuse archived stages and publish the desktop article only after success."""
    started = time.monotonic()
    cancel_event = cancel or Event()
    sibling_cancel = Event()
    if cancel_event.is_set():
        sibling_cancel.set()
    cover_cancel = Event()
    agent = RunProvider(agent, jobs, progress=progress)
    root = library.expanduser()
    output = output.expanduser() if output is not None else None
    auth_options = {}
    if cookies_from_browser is not None:
        auth_options["cookies_from_browser"] = cookies_from_browser
    if cookies_file is not None:
        auth_options["cookies_file"] = cookies_file
    if asr is not None:
        auth_options["asr"] = asr
        auth_options["asr_cache_dir"] = asr_cache_dir or root / ".asr"
    report(progress, "extract", "Checking saved subtitles")
    with error_context("extract"):
        folder, raw, reused = _run_input(source, root, output, progress, auth_options)
    transcript = folder / "transcript.json"
    message = (f"Reused the original transcript: {transcript}" if reused
               else f"Original transcript saved: {transcript}")
    report(progress, "saved_transcript", message, work_dir=str(folder))
    cover_thread: Thread | None = None
    if find_local_cover(folder) is None:
        candidates = cover_candidates(raw.source)
        if candidates:
            cover_thread = Thread(
                target=download_cover, args=(candidates, folder),
                kwargs={"cancel": cover_cancel},
                name="linkread-cover", daemon=True,
            )
            cover_thread.start()

    note_path, saved_note = _run_note(folder, raw, allow_corrupt_replace=allow_corrupt_replace)
    cache_dir = folder / ".ai-checkpoints"
    extras = load_extras(note_path)
    target_language = _output_language(raw, page_language)
    language_options = {"language": target_language} if target_language else {}
    translating = needs_translation(raw, page_language)
    # Full translated editions render the target-language text directly, so
    # spending extra batches proofreading the original-language text is unnecessary.
    effective_polish = polish and not translating
    polish_max_chars = 5000 if max_chars is None else max_chars
    translation_max_chars = 5000 if max_chars is None else min(max_chars, 5000)

    def _run_analysis(fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except BaseException:
            sibling_cancel.set()
            cover_cancel.set()
            raise

    def analyze(workers):
        result = _run_analysis(
            enrich, raw, agent, max_chars=max_chars, timeout_seconds=timeout,
            progress=progress, workers=workers, cache_dir=cache_dir, cancel=cancel_event, **language_options,
        )
        _save_json(result, note_path)
        report(progress, "ai_saved", "AI analysis complete. Reusable notes saved")
        return result

    def publish(document):
        result = complete_extras(
            document, extras, agent, timeout_seconds=timeout, progress=progress,
            cache_dir=cache_dir, cancel=cancel_event, **language_options,
        )
        # Save this successful independent stage even if proofreading later fails.
        if result is not extras:
            save_missing_extras(note_path, extras, result)
        if result.catalog is not None:
            save_catalog(note_path, result.catalog, document)
        return result

    def translate(workers):
        return prepare_edition(
            folder, raw, page_language, agent, max_chars=translation_max_chars,
            timeout_seconds=timeout, workers=workers, progress=progress, cache_dir=cache_dir, cancel=sibling_cancel,
        )

    saved_edition = load_edition(folder, raw)
    edition_ready = saved_edition is not None and saved_edition.language == page_language
    edition = saved_edition if edition_ready else None

    note = saved_note
    try:
        if translating and not edition_ready and jobs >= 2:
            # Translation depends only on raw cues; overlap it with analysis and
            # publication inside the same shared global concurrency budget.
            report(progress, "parallel_start", "Starting AI analysis and subtitle translation together under one concurrency limit")
            with ThreadPoolExecutor(max_workers=2, thread_name_prefix="linkread-translate") as pool:
                translation_future = pool.submit(translate, jobs)
                if note is None:
                    note = analyze(min(3, jobs))
                else:
                    report(progress, "reuse", "Reused the complete AI analysis")
                publication = pool.submit(publish, note)
                completed = publication.result()
                edition = translation_future.result()
        elif note is None and effective_polish and jobs >= 3:
            # Punctuation edits depend only on source text, not its AI summary. Start
            # immediately, then split verified text at the real chapter boundaries.
            report(progress, "parallel_start", "Starting AI analysis and transcript proofreading together under one concurrency limit")
            with ThreadPoolExecutor(max_workers=2, thread_name_prefix="linkread-stages") as pool:
                early_reading = pool.submit(
                    polish_reading, reading_seed(raw, agent), agent,
                    max_chars=polish_max_chars, timeout_seconds=timeout, progress=progress,
                    workers=jobs, cache_dir=cache_dir, cancel=cancel_event,
                )
                note = analyze(min(3, jobs))
                publication = pool.submit(publish, note)
                note = attach_reading(note, early_reading.result())
                _save_json(note, note_path)
                completed = publication.result()
        else:
            if note is None:
                note = analyze(jobs)
            else:
                report(progress, "reuse", "Reused the complete AI analysis")
            needs_polish = effective_polish and not note.analysis.reading_paragraphs
            needs_publication = any(getattr(extras, name) is None for name in ("reading", "mindmap", "quotes", "catalog"))
            if needs_polish and needs_publication and jobs >= 2:
                report(progress, "parallel_start", "Running independent AI stages in parallel")
                with ThreadPoolExecutor(max_workers=2, thread_name_prefix="linkread-publish") as pool:
                    publication = pool.submit(publish, note)
                    proof = polish_reading(
                        reading_seed(raw, agent) if jobs >= 3 else note, agent,
                        max_chars=polish_max_chars, timeout_seconds=timeout, progress=progress,
                        workers=jobs, cache_dir=cache_dir, cancel=cancel_event,
                    )
                    note = attach_reading(note, proof) if jobs >= 3 else proof
                    _save_json(note, note_path)
                    completed = publication.result()
            else:
                if needs_polish:
                    proof = polish_reading(
                        reading_seed(raw, agent) if jobs >= 3 else note, agent,
                        max_chars=polish_max_chars, timeout_seconds=timeout, progress=progress,
                        workers=jobs, cache_dir=cache_dir, cancel=cancel_event,
                    )
                    note = attach_reading(note, proof) if jobs >= 3 else proof
                    _save_json(note, note_path)
                completed = publish(note)
            if not needs_polish:
                report(progress, "polish_reuse" if effective_polish else "polish_skipped",
                       "Reused the proofread transcript" if effective_polish else "Skipped proofreading")
    except BaseException:
        cover_cancel.set()
        if cancel_event.is_set():
            sibling_cancel.set()
        raise
    report(progress, "article_ai_done", "AI analysis and reading details complete")
    completed = load_extras(note_path)
    if edition is None:
        edition = translate(jobs)

    report(progress, "render", "Saving the article archive" if output is None else "Rendering the offline HTML article")
    # The archived page carries the cover when it arrives within the existing budget.
    if cover_thread is not None:
        cover_thread.join(timeout=12)
        if cover_thread.is_alive():
            cover_cancel.set()
            cover_thread.join(timeout=0.5)
    render_started = time.monotonic()
    metadata = article_metadata(note, note_path, overview=completed.reading)
    if output is None:
        # Pure-JSON archive: validate render inputs deterministically and publish
        # a lightweight manifest; HTML is rendered on demand when opened or exported.
        if edition:
            edition.verify(raw)
        overview = completed.reading or note_overview(note)
        chapters = overview.sections if overview else []
        if chapters and chapters[-1].start_segment_index >= len(raw.segments):
            raise LinkReadError("The subtitle indexes in the article contents are outside the current transcript")
        if completed.quotes:
            try:
                completed.quotes.verify_source(raw)
            except ValueError as exc:
                raise LinkReadError(f"The quotes file is invalid: {exc}") from exc
        article = write_manifest(folder, has_analysis=True)
        html_seconds = 0.0
    else:
        home = site / "index.html" if site is not None else None
        home_href = None
        if home is not None:
            try:
                home_href = quote(Path(relpath(home, folder)).as_posix())
            except ValueError:  # The files can be on different Windows drives.
                home_href = home.resolve().as_uri()
        article = folder / "index.html"
        write_text(article, render_html(note, extras=completed, home_href=home_href,
                                       category=metadata["category"], description=metadata["description"],
                                       title=metadata["title"], edition=edition,
                                       cover_url=cover_source(folder, display_thumbnail(raw.source))))
        html_seconds = round(time.monotonic() - render_started, 3)
    metrics = {"wall_seconds": round(time.monotonic() - started, 3),
               "html_seconds": html_seconds,
               "model_calls": agent.calls, "cache_hits": agent.cache_hits,
               "model_seconds_sum": round(agent.model_seconds, 3),
               "model_seconds_max": round(agent.longest_model_seconds, 3),
               "queue_seconds_sum": round(agent.queue_seconds, 3),
               "concurrency_limit": jobs, "max_concurrency": agent.peak_concurrency,
               "prompt_chars_sum": agent.prompt_chars, "prompt_chars_max": agent.max_prompt_chars,
               "output_json_chars_sum": agent.output_chars, "output_json_chars_max": agent.max_output_chars}
    write_text(folder / ".performance.json", json.dumps(metrics, ensure_ascii=False, indent=2))
    report(progress, "performance", f"Elapsed: {metrics['wall_seconds']:.1f} s, model requests: {agent.calls}, batches reused: {agent.cache_hits}")
    report(progress, "saved_article", f"Article archive saved: {article}" if output is None else f"Reading page saved: {article}")
    if site is not None:
        report(progress, "site", "Updating the offline library")
        count = build_site(root, site, language=page_locale(raw, page_language))
        report(progress, "saved_site", f"Offline library updated: {site / 'index.html'} ({count} articles)")
    return article
