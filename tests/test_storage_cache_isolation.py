"""Verify that --cache-dir keeps synced libraries free of local locks, caches and staging."""

from hashlib import sha256
import json
import sys

import pytest

from linkread_desktop import desktop
from linkread_desktop.ai.provider import ProviderError
from test_ai_notes import FakeProvider, make_transcript


def invoke_with_cache(monkeypatch, capsys, library, cache_dir, *args):
    monkeypatch.setattr(
        sys, "argv",
        ["linkread_desktop.desktop", "--library", str(library), "--cache-dir", str(cache_dir), *args],
    )
    status = desktop.main()
    output = capsys.readouterr()
    assert output.err == ""
    return status, [json.loads(line) for line in output.out.splitlines()]


def test_cache_dir_keeps_synced_library_free_of_caches_locks_and_staging(tmp_path, monkeypatch, capsys):
    provider = FakeProvider()
    raw = make_transcript(num=20, text="一段适合在多台 Mac 间同步阅读的原文内容。" * 25)
    source = raw.source.url

    monkeypatch.setattr("linkread_desktop.generation.extract_document", lambda url, *, progress: raw)
    monkeypatch.setattr(desktop, "make_provider", lambda *args, **kwargs: provider)

    library = tmp_path / "iCloudDrive" / "LinkRead"
    cache_dir = tmp_path / "app-data" / "runtime" / "abc123"

    # 1. Generate article cleanly into synced library via local staging.
    status, events = invoke_with_cache(monkeypatch, capsys, library, cache_dir, "generate", source)
    assert status == 0
    article = events[-1]["article"]
    article_dir = library / article["id"]
    assert (article_dir / "manifest.json").is_file()
    assert (article_dir / "transcript.json").is_file()
    assert (article_dir / "note.json").is_file()

    # Synced library root must NOT contain local runtime files or lock files.
    root_names = {p.name for p in library.iterdir()}
    assert root_names == {article["id"]}
    article_names = {p.name for p in article_dir.iterdir()}
    for local_only in (".ai-checkpoints", ".generation-identity.json", ".reader.html", ".reader-cache.json"):
        assert local_only not in article_names

    # 2. List library: index and lock live strictly in cache_dir.
    status, listed = invoke_with_cache(monkeypatch, capsys, library, cache_dir, "library")
    assert status == 0 and len(listed[0]["articles"]) == 1
    assert (cache_dir / ".library-index.json").is_file()
    assert (cache_dir / ".article-state.lock").is_file()
    assert {p.name for p in library.iterdir()} == {article["id"]}

    # 3. Prepare reader HTML: rendered HTML lives in cache_dir, never inside library.
    status, prepared = invoke_with_cache(monkeypatch, capsys, library, cache_dir, "reader", article["id"])
    assert status == 0 and prepared[0]["type"] == "reader"
    article_hash = sha256(article["id"].encode("utf-8")).hexdigest()
    cached_html = cache_dir / "readers" / article_hash / "reader.html"
    assert cached_html.is_file() and 'id="tab-summary"' in cached_html.read_text(encoding="utf-8")
    assert not (article_dir / ".reader.html").exists()
    assert not (article_dir / ".reader-cache.json").exists()

    # 4. Reading state and custom article details DO save into the article folder for sync.
    status, state = invoke_with_cache(
        monkeypatch, capsys, library, cache_dir, "reading-state", "--read", "true", "--starred", "true", "--", article["id"],
    )
    assert status == 0 and state[0]["isRead"] is True and state[0]["isStarred"] is True
    assert (article_dir / ".reading-state.json").is_file()
    assert not (library / ".article-state.lock").exists()

    details_payload = json.dumps({"title": "Synced Custom Title", "category": "Tech"})
    status, updated = invoke_with_cache(
        monkeypatch, capsys, library, cache_dir, "update-article-details", "--values", details_payload, "--", article["id"],
    )
    assert status == 0 and updated[0]["title"] == "Synced Custom Title"
    assert (article_dir / ".article-details.json").is_file()

    # 5. Regenerating with --replace preserves synced manual metadata & cleans up backups.
    status, replaced = invoke_with_cache(monkeypatch, capsys, library, cache_dir, "generate", "--replace", source)
    assert status == 0 and replaced[-1]["article"]["title"] == "Synced Custom Title"
    assert replaced[-1]["article"]["isRead"] is True and replaced[-1]["article"]["isStarred"] is True
    assert {p.name for p in library.iterdir()} == {article["id"]}
    assert ".ai-checkpoints" not in {p.name for p in article_dir.iterdir()}


def test_cache_dir_failed_generation_leaves_synced_library_empty_and_resumes(tmp_path, monkeypatch, capsys):
    raw = make_transcript(num=10, text="失败后可从本机暂存恢复的内容。" * 15)
    source = raw.source.url

    class FailingProvider:
        name = "codex"
        def generate(self, *args, **kwargs):
            raise ProviderError("模型暂时不可用")

    monkeypatch.setattr("linkread_desktop.generation.extract_document", lambda url, *, progress: raw)
    monkeypatch.setattr(desktop, "make_provider", lambda *args, **kwargs: FailingProvider())

    library = tmp_path / "synced-library"
    cache_dir = tmp_path / "local-cache"
    status, events = invoke_with_cache(monkeypatch, capsys, library, cache_dir, "generate", source)
    assert status == 1 and events[-1]["type"] == "error"
    # Synced library remains completely clean after a failed run.
    assert not any(library.iterdir())
    # Preview snapshot and staging remain locally resumable in cache_dir.
    assert (cache_dir / ".transcript-previews").is_dir()
    assert (cache_dir / ".generation-staging").is_dir()

    # Retry succeeds and publishes cleanly.
    monkeypatch.setattr(desktop, "make_provider", lambda *args, **kwargs: FakeProvider())
    status, events = invoke_with_cache(monkeypatch, capsys, library, cache_dir, "generate", source)
    assert status == 0 and events[-1]["type"] == "completed"
    assert len(list(library.iterdir())) == 1


def test_cache_dir_recovers_orphaned_publish_dirs_and_rejects_symlinks(tmp_path, monkeypatch, capsys):
    library = tmp_path / "synced-library"
    library.mkdir()
    orphan = library / ".linkread-publish-deadbeef"
    orphan.mkdir()
    (orphan / "transcript.json").write_text("{}", encoding="utf-8")
    cache_dir = tmp_path / "local-cache"

    status, listed = invoke_with_cache(monkeypatch, capsys, library, cache_dir, "library")
    assert status == 0 and listed[0]["articles"] == []
    assert not orphan.exists()

    # Symlink cache_dir must be rejected.
    real_cache = tmp_path / "real-cache"
    real_cache.mkdir()
    symlink_cache = tmp_path / "symlink-cache"
    symlink_cache.symlink_to(real_cache)
    status, events = invoke_with_cache(monkeypatch, capsys, library, symlink_cache, "library")
    assert status == 1 and events[-1]["type"] == "error"
