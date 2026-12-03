import json
import sys
from types import SimpleNamespace

import pytest

from linkread_desktop import fs_safe, library_search, user_highlights
from linkread_desktop.archive_manifest import write_manifest
from linkread_desktop.desktop import _article_markdown, _library_records, _prepared_reader, _publish_replacement, main
from linkread_desktop.errors import LinkReadError
from linkread_desktop.models import SourceInfo, TranscriptDocument, TranscriptSegment
from linkread_desktop.reader_cache import archive_signature
from linkread_desktop.renderers.html import render_html
from linkread_desktop.translation import ReadingEdition, _digest
from linkread_desktop.user_highlights import (
    USER_HIGHLIGHTS_FILENAME, add_user_highlight, delete_user_highlight,
    load_user_highlights, update_user_highlight,
)


@pytest.fixture
def archive(tmp_path):
    folder = tmp_path / "archive"
    folder.mkdir()
    raw = TranscriptDocument(
        source=SourceInfo(platform="local", title="A saved reading"),
        transcript_source="local", language="en",
        segments=[
            TranscriptSegment(start_ms=0, end_ms=1000, text="The opening cadence."),
            TranscriptSegment(start_ms=134999, end_ms=135999, text="The cadence returns near the river."),
        ],
    )
    (folder / "transcript.json").write_text(raw.model_dump_json(), encoding="utf-8")
    write_manifest(folder, has_analysis=False)
    return folder, raw


def test_crud_keeps_original_content_and_backfills_clock(archive, monkeypatch):
    folder, raw = archive
    transcript = (folder / "transcript.json").read_bytes()
    note_path = folder / "note.json"
    note_path.write_text("{}", encoding="utf-8")
    assert load_user_highlights(folder).highlights == []
    monkeypatch.setattr(user_highlights, "time_ns", lambda: 1_700_000_000_123_000_000)
    highlight, document = add_user_highlight(folder, raw, quote="  near the river. \n", start_segment_index=1)
    assert highlight.quote == "near the river."
    assert highlight.time_label == "02:14"
    assert highlight.color == "amber" and not highlight.note
    assert highlight.created_at == highlight.updated_at == 1_700_000_000_123
    assert document.highlights == [highlight]
    assert load_user_highlights(folder) == document
    monkeypatch.setattr(user_highlights, "time_ns", lambda: 1_700_000_001_000_000_000)
    saved, _ = update_user_highlight(folder, highlight.id, note="Return to this point.", color="rose")
    assert saved.note == "Return to this point." and saved.color == "rose"
    assert saved.updated_at == 1_700_000_001_000 and saved.created_at == highlight.created_at
    assert saved.quote == highlight.quote and saved.time_label == "02:14"
    assert delete_user_highlight(folder, highlight.id).highlights == []
    assert (folder / "transcript.json").read_bytes() == transcript
    assert note_path.read_text(encoding="utf-8") == "{}"


@pytest.mark.parametrize("values", [
    {"quote": " \n\t "}, {"quote": "字" * 2001}, {"note": "字" * 4001}, {"color": "teal"},
    {"start_segment_index": -1}, {"start_segment_index": True}, {"start_segment_index": 2},
    {"end_segment_index": 1}, {"start_segment_index": 1, "end_segment_index": 0},
    {"start_segment_index": 0, "end_segment_index": 2},
])
def test_rejects_invalid_add_without_creating_file(archive, values):
    folder, raw = archive
    with pytest.raises(LinkReadError):
        add_user_highlight(folder, raw, **{"quote": "cadence", **values})
    assert not (folder / USER_HIGHLIGHTS_FILENAME).exists()


def test_rejects_invalid_updates_and_failed_atomic_write(archive, monkeypatch):
    folder, raw = archive
    item, _ = add_user_highlight(folder, raw, quote="cadence")
    path = folder / USER_HIGHLIGHTS_FILENAME
    saved = path.read_bytes()
    for fields in ({}, {"color": "red"}, {"note": "x" * 4001}, {"note": None}):
        with pytest.raises(LinkReadError):
            update_user_highlight(folder, item.id, **fields)
    for invalid_id in ("../different", "f" * 65, "012345"):
        with pytest.raises(LinkReadError):
            delete_user_highlight(folder, invalid_id)

    def fail(*_):
        raise OSError("disk full")

    monkeypatch.setattr(user_highlights, "write_text", fail)
    with pytest.raises(OSError, match="disk full"):
        update_user_highlight(folder, item.id, note="Pending")
    assert path.read_bytes() == saved


def test_limits_and_corruption_preserve_existing_file(archive):
    folder, raw = archive
    item, document = add_user_highlight(folder, raw, quote="cadence")
    path = folder / USER_HIGHLIGHTS_FILENAME
    row = item.model_dump()
    document = document.model_dump()

    def write(rows, version=1):
        path.write_text(json.dumps({**document, "version": version, "highlights": rows}), encoding="utf-8")

    write([row, row])
    with pytest.raises(LinkReadError, match="Could not read"):
        load_user_highlights(folder)
    write([row], True)
    with pytest.raises(LinkReadError, match="Could not read"):
        load_user_highlights(folder)
    write([{**row, "id": f"{index:x}"} for index in range(500)])
    saved = path.read_bytes()
    with pytest.raises(LinkReadError, match="500 highlights"):
        add_user_highlight(folder, raw, quote="another quote")
    assert path.read_bytes() == saved
    # Allow 499 short highlights but reject an update that would cross the byte limit.
    rows = [{**row, "id": f"{index:x}", "note": "x" * 1900} for index in range(499)]
    write(rows)
    saved = path.read_bytes()
    large = "字" * 4000
    with pytest.raises(LinkReadError, match="1 MiB"):
        add_user_highlight(folder, raw, quote="字" * 2000, note=large)
    assert path.read_bytes() == saved
    path.write_bytes(b" " * (1024 * 1024 + 1))
    with pytest.raises(LinkReadError, match="Could not read"):
        load_user_highlights(folder)


def test_rejects_symlinks_and_reparse_files(archive, tmp_path, monkeypatch):
    folder, raw = archive
    path = folder / USER_HIGHLIGHTS_FILENAME
    outside = tmp_path / "outside.json"
    outside.write_text("{}", encoding="utf-8")
    try:
        path.symlink_to(outside)
    except OSError:
        pytest.skip("Creating symlinks requires privileges on this system")
    with pytest.raises(LinkReadError):
        load_user_highlights(folder)
    with pytest.raises(LinkReadError):
        add_user_highlight(folder, raw, quote="cadence")
    assert outside.read_text(encoding="utf-8") == "{}"
    path.unlink()
    add_user_highlight(folder, raw, quote="cadence")
    real_lstat = type(path).lstat

    def reparse(self):
        original = real_lstat(self)
        if self == path:
            return SimpleNamespace(st_mode=original.st_mode, st_reparse_tag=0xA0000003)
        return original

    monkeypatch.setattr(type(path), "lstat", reparse)
    with pytest.raises(LinkReadError, match="highlights file is unavailable"):
        user_highlights._check_target(path)
    assert not fs_safe.is_regular_file(path.lstat())


def test_regeneration_preserves_exact_highlight_bytes(archive, tmp_path):
    folder, raw = archive
    add_user_highlight(folder, raw, quote="near the river.", note="Keep me", start_segment_index=1)
    expected = (folder / USER_HIGHLIGHTS_FILENAME).read_bytes()
    candidate = tmp_path / ".staging" / folder.name
    candidate.mkdir(parents=True)
    (candidate / "transcript.json").write_text(raw.model_dump_json(), encoding="utf-8")
    marker = write_manifest(candidate, has_analysis=False)
    cache = tmp_path / ".cache"
    result = _publish_replacement(marker, folder.parent, cache_dir=cache)
    assert result == folder / marker.name
    assert (folder / USER_HIGHLIGHTS_FILENAME).read_bytes() == expected


def test_browser_cache_markdown_and_search_read_current_highlights(archive, monkeypatch):
    folder, raw = archive
    first_read = _prepared_reader(folder / "manifest.json")
    _library_records(folder.parent)
    before = archive_signature(folder)
    before_reader = archive_signature(folder, reader=True)
    item, _ = add_user_highlight(folder, raw, quote="cadence", note="Investigate the floodplain",
                                 start_segment_index=1, end_segment_index=1)
    assert archive_signature(folder) == before
    assert archive_signature(folder, reader=True) != before_reader
    monkeypatch.setattr("linkread_desktop.desktop._article_record", lambda *_: pytest.fail("Rebuilt library metadata"))
    assert _library_records(folder.parent)["articles"][0]["id"] == folder.name
    assert _prepared_reader(folder / "manifest.json")["revision"] != first_read["revision"]
    html = (folder / ".reader.html").read_text(encoding="utf-8")
    assert html.count(f'<mark class="user-hl" data-hl-id="{item.id}"') == 1
    assert 'data-has-note="true">cadence</mark>' in html
    assert '<div id="my-highlights"' in html
    assert "Investigate the floodplain" in html
    for mode in ("readable", "full"):
        exported = _article_markdown(folder.parent, folder.name, content=mode, include_timestamped=False)
        assert "## 我的高亮与批注" in exported
        assert "> **[02:14]** cadence" in exported and "- 批注：Investigate the floodplain" in exported
    for query, snippet in (("cadence", "cadence"), ("floodplain", "Investigate the floodplain")):
        hit, = library_search.search_library(folder.parent, query)
        assert hit == {"articleId": folder.name, "matchKind": "highlight", "snippet": snippet,
                       "startSegmentIndex": 1, "timeLabel": "02:14"}


def test_search_never_hydrates_highlight_placeholders(archive, monkeypatch):
    folder, raw = archive
    add_user_highlight(folder, raw, quote="cadence", note="Hidden cloud note", start_segment_index=1)
    local_stat = library_search._local_stat
    monkeypatch.setattr(library_search, "_local_stat",
                        lambda path: None if path.name == USER_HIGHLIGHTS_FILENAME else local_stat(path))
    assert library_search.search_library(folder.parent, "Hidden cloud note") == []


def test_rendered_translation_and_cross_paragraph_highlights_are_safe(archive):
    folder, raw = archive
    edition = ReadingEdition(language="zh-CN", source_digest=_digest(raw), cues=["开场。", "河边再次响起。"])
    translated, _ = add_user_highlight(folder, raw, quote="再次响起", note="</script><img src=x>", start_segment_index=1)
    original, saved = add_user_highlight(folder, raw, quote="cadence. The cadence", start_segment_index=0, end_segment_index=1)
    html = render_html(raw, edition=edition, language="zh-CN", user_highlights=saved.highlights)
    assert f'data-hl-id="{translated.id}"' in html and "再次响起</mark>" in html
    assert html.count(f'data-hl-id="{original.id}"') == 2
    assert "我的高亮" in html and "</script><img src=x>" not in html


def test_json_file_sidecar_commands(archive, tmp_path, capsys, monkeypatch):
    folder, _ = archive
    cache = tmp_path / ".cache"
    cache.mkdir()
    payload = cache / "highlight.json"
    payload.write_text(json.dumps({"quote": "-- a quoted line", "startSegmentIndex": 1}), encoding="utf-8")
    base = ["--library", str(folder.parent), "--cache-dir", str(cache)]

    def invoke(command, *args):
        monkeypatch.setattr(sys, "argv", ["linkread-sidecar", *base, f"user-highlights-{command}", *args])
        assert main() == 0
        return json.loads(capsys.readouterr().out)

    assert invoke("load", folder.name)["highlights"] == []
    added = invoke("add", "--payload-file", str(payload), "--", folder.name)
    item = added["highlight"]
    assert added["articleId"] == folder.name
    assert item["quote"] == "-- a quoted line" and item["startSegmentIndex"] == 1 and item["timeLabel"] == "02:14"
    payload.write_text(json.dumps({"note": "Note on the river", "color": "blue"}), encoding="utf-8")
    edited = invoke("update", "--payload-file", str(payload), "--", folder.name, item["id"])
    assert edited["highlight"]["note"] == "Note on the river"
    assert invoke("load", folder.name)["highlights"] == edited["highlights"]
    assert invoke("delete", "--", folder.name, item["id"])["highlights"] == []
