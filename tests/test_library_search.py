import json
import os
import subprocess
import sys

import pytest

from linkread_desktop.archive_manifest import write_manifest
from linkread_desktop.desktop import _library_records
from linkread_desktop.library_search import search_library
from linkread_desktop.models import SourceInfo, TranscriptDocument, TranscriptSegment
from linkread_desktop.reader_cache import INDEX_VERSION, LIBRARY_INDEX
from linkread_desktop.translation import EDITION_FILE, ReadingEdition, _digest


def save(folder, name, value):
    (folder / name).write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


def archive(library, name, *, title="Archive", texts=("Opening remarks.",), updated=1000, author=None):
    folder = library / name
    folder.mkdir()
    transcript = TranscriptDocument(
        source=SourceInfo(platform="local", title=title, author=author),
        language="en", transcript_source="local",
        segments=[TranscriptSegment(text=text, start_ms=i * 394_000) for i, text in enumerate(texts)],
    )
    (folder / "transcript.json").write_text(transcript.model_dump_json(), encoding="utf-8")
    marker = write_manifest(folder, has_analysis=False)
    os.utime(marker, (updated, updated))
    return folder, transcript


def test_searches_saved_fields_and_grounds_chapter_jumps(tmp_path):
    folder, _ = archive(tmp_path, "archive", title="Ｆｉｅｌｄ Notes", author="Straße Research",
                        texts=("Opening remarks.", "译者讨论一条鞭法的推行。"))
    save(folder, "catalog.json", {"category": "History", "tags": ["Fiscal reform"]})
    save(folder, "concepts.json", {"concepts": [{"term": "Cadastre", "explanation": "A parcel register"}]})
    save(folder, "reading.json", {"lead": "Agrarian institutions", "sections": [
        {"title": "Chapter title", "summary": "Rural administration", "start_segment_index": 1},
    ]})
    save(folder, "note.json", {"analysis": {"summary": "Administrative changes", "keywords": ["Land tenure"],
                                           "takeaways": ["Silver payments"]}})

    for query, kind in [
        ("  field notes  ", "title"), ("STRASSE", "tag"), ("History", "tag"),
        ("Fiscal REFORM", "tag"), ("parcel register", "keyword"), ("Land tenure", "keyword"),
        ("Agrarian institutions", "summary"), ("Administrative changes", "summary"), ("Silver payments", "summary"),
    ]:
        hit, = search_library(tmp_path, query)
        assert (hit["articleId"], hit["matchKind"], hit["startSegmentIndex"], hit["timeLabel"]) == (
            "archive", kind, None, None,
        )
    for query, kind in [("Rural administration", "summary"), ("Chapter title", "summary"), ("一条鞭法", "transcript")]:
        hit, = search_library(tmp_path, query)
        assert (hit["matchKind"], hit["startSegmentIndex"], hit["timeLabel"]) == (kind, 1, "06:34")
    assert search_library(tmp_path, "cadastre payments 一条鞭法")
    assert search_library(tmp_path, "cadastre absent 一条鞭法") == []
    assert search_library(tmp_path, " \t\n") == []


def test_snippet_and_best_cue_for_a_phrase(tmp_path):
    folder, _ = archive(tmp_path, "archive", texts=(
        "Aurora appeared a long time before the violet sky.",
        "Opening context and details. " * 20 + "\nThe aurora violet bands appeared.\t" + " Closing context and details." * 20,
    ))
    hit, = search_library(tmp_path, "aurora violet")
    assert hit["startSegmentIndex"] == 1
    assert hit["timeLabel"] == "06:34"
    snippet = hit["snippet"]
    source = json.loads((folder / "transcript.json").read_text())["segments"][1]["text"]
    assert len(snippet) <= 160 and snippet.startswith("…") and snippet.endswith("…")
    assert "aurora violet" in snippet and "\n" not in snippet and "\t" not in snippet
    assert f" {snippet.strip('…')} " in " ".join(source.split())


@pytest.mark.parametrize("embedded", [False, True])
def test_searches_verified_translated_cues(tmp_path, embedded):
    folder, raw = archive(tmp_path, "archive", texts=("Opening remarks.", "There were silver payments."))
    edition = ReadingEdition(language="zh-CN", source_digest=_digest(raw), cues=["开场白。", "税款改为白银支付。"])
    edition_json = edition.model_dump(mode="json")
    if embedded:
        save(folder, "note.json", {"reading_edition": edition_json})
    else:
        save(folder, EDITION_FILE, edition_json)
    hit, = search_library(tmp_path, "白银支付")
    assert hit == {"articleId": "archive", "matchKind": "transcript", "snippet": "税款改为白银支付。",
                   "startSegmentIndex": 1, "timeLabel": "06:34"}
    # A translation copied from other source material cannot produce a seek target.
    raw.segments[0].text = "Different source material."
    (folder / "transcript.json").write_text(raw.model_dump_json(), encoding="utf-8")
    assert search_library(tmp_path, "白银支付") == []


def test_ranking_and_limit(tmp_path):
    archive(tmp_path, "exact-title", title="River bank", updated=100)
    archive(tmp_path, "title", title="An account of the river bank", updated=200)
    new, _ = archive(tmp_path, "new-tag", updated=400)
    old, _ = archive(tmp_path, "old-tag", updated=300)
    for folder in (new, old):
        save(folder, "catalog.json", {"category": "History", "tags": ["river bank"]})
    summary, _ = archive(tmp_path, "summary", updated=500)
    save(summary, "reading.json", {"lead": "river bank"})
    archive(tmp_path, "cue", texts=("On the river bank.",), updated=600)

    assert [hit["articleId"] for hit in search_library(tmp_path, "river bank")] == [
        "exact-title", "title", "new-tag", "old-tag", "summary", "cue",
    ]
    assert [hit["articleId"] for hit in search_library(tmp_path, "river bank", limit=0)] == ["exact-title"]


def test_query_and_result_limits(tmp_path):
    query = "温" * 200
    for index in range(51):
        archive(tmp_path, f"archive-{index:02}", title=query)
    assert len(search_library(tmp_path, query + "ignored", limit=100)) == 50
    assert len(search_library(tmp_path, query)) == 30


def test_search_ignores_symlinks_unpublished_folders_and_oversized_optional_files(tmp_path):
    library = tmp_path / "library"
    library.mkdir()
    outside, _ = archive(tmp_path, "outside", title="External secret", texts=("External secret",))
    archive(library, "local")
    unpublished, _ = archive(library, "unpublished", title="External secret")
    (unpublished / "manifest.json").unlink()
    transcript, _ = archive(library, "linked-transcript", title="External secret")
    (transcript / "transcript.json").unlink()
    concepts = outside / "concepts.json"
    concepts.write_text('{"concepts":[{"term":"External secret"}]}', encoding="utf-8")
    try:
        (library / "outside").symlink_to(outside, target_is_directory=True)
        (transcript / "transcript.json").symlink_to(outside / "transcript.json")
        (library / "local" / "concepts.json").symlink_to(concepts)
    except OSError:
        pytest.skip("Creating a symlink requires privileges on this system")
    save(library / "local", "reading.json", {"lead": "External secret", "padding": "x" * (256 * 1024)})
    assert search_library(library, "External secret") == []
    assert search_library(library / "outside", "External secret") == []
    assert search_library(library, "Opening remarks")[0]["articleId"] == "local"


def test_index_rebuilds_old_entries_and_retains_discoverable_tags(tmp_path, monkeypatch):
    folder, _ = archive(tmp_path, "tagged")
    legacy, _ = archive(tmp_path, "legacy")
    save(legacy, "catalog.json", {"category": "History"})
    archive(tmp_path, "uncategorized")
    save(folder, "catalog.json", {"category": "History", "tags": [" Tax ", "Tax", "Land", "", "Silver", "Records", "Extra"]})
    expected = {"tagged": ["Tax", "Land", "Silver", "Records"], "legacy": [], "uncategorized": []}

    def tags():
        return {item["id"]: item["tags"] for item in _library_records(tmp_path)["articles"]}

    assert tags() == expected
    path = tmp_path / LIBRARY_INDEX
    index = json.loads(path.read_text())
    assert index["version"] == INDEX_VERSION
    assert index["entries"]["tagged"]["record"]["tags"] == expected["tagged"]
    index["version"] -= 1
    for entry in index["entries"].values():
        entry["record"].pop("tags")
    save(tmp_path, LIBRARY_INDEX, index)
    assert tags() == expected
    assert json.loads(path.read_text())["version"] == INDEX_VERSION
    monkeypatch.setattr("linkread_desktop.desktop._article_record", lambda *_: pytest.fail("reparsed unchanged archive"))
    assert tags() == expected


def test_search_sidecar_accepts_option_like_queries(tmp_path):
    archive(tmp_path, "archive", title="--local-only")
    output = subprocess.check_output(
        [sys.executable, "-m", "linkread_desktop.desktop", "search-library", "--library", str(tmp_path),
         "--query=--local-only", "--limit", "1"],
        text=True,
    )
    result = json.loads(output)
    assert (result["type"], result["query"], result["hits"][0]["articleId"]) == ("library_search", "--local-only", "archive")
