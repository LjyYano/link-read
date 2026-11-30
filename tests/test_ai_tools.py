import argparse
import json
import re
from pathlib import Path

import pytest

from linkread_desktop.ai import tools

ROOT = Path(__file__).parent.parent
CASES = json.loads((ROOT / "tests/fixtures/ai_tools_registry.json").read_text(encoding="utf-8"))


def registry_text(case):
    return json.dumps({"version": case.get("version", 1), "tools": case["tools"]}, ensure_ascii=False)


def test_shipped_registry_lists_the_tools_in_order():
    assert tools.tool_ids() == ("codex", "claude", "api", "copilot", "antigravity")
    assert tools.cli_tool_ids() == tuple(tool_id for tool_id in tools.tool_ids() if tool_id != "api")
    assert tools.tool("codex").efforts == ("minimal", "low", "medium", "high", "xhigh", "max", "ultra")
    assert tools.tool("claude").efforts == ("low", "medium", "high", "xhigh", "max")
    assert tools.tool("api").kind == "api"
    assert tools.tool("api").name_en == "Custom API"
    assert tools.tool("antigravity").executables == ("agy",)


@pytest.mark.parametrize("case", CASES["valid"], ids=lambda case: case["name"])
def test_shared_valid_registries_parse(case):
    specs = tools.load_registry(registry_text(case))
    assert tuple(spec.id for spec in specs) == tuple(case["ids"])
    assert tuple(spec.id for spec in specs if spec.kind == "cli") == tuple(case["cliIds"])


@pytest.mark.parametrize("case", CASES["invalid"], ids=lambda case: case["name"])
def test_shared_invalid_registries_are_rejected(case):
    with pytest.raises(tools.RegistryError):
        tools.load_registry(registry_text(case))


def test_lookup_helpers():
    assert tools.is_tool_id("api")
    assert not tools.is_tool_id("Codex")
    assert not tools.is_tool_id("nope")
    with pytest.raises(KeyError):
        tools.tool("nope")


def test_generate_accepts_every_registry_tool_id():
    from linkread_desktop import desktop
    parser = desktop.build_parser()
    generate = next(action for action in parser._actions if isinstance(action, argparse._SubParsersAction)).choices["generate"]
    provider = next(action for action in generate._actions if action.dest == "provider")
    assert tuple(provider.choices) == tools.tool_ids()
    assert provider.default == "codex"


def test_note_document_accepts_registry_tool_ids_only():
    from linkread_desktop.ai.models import NoteAnalysis, NoteDocument
    from linkread_desktop.models import SourceInfo, TranscriptDocument, TranscriptSegment
    raw = TranscriptDocument(
        source=SourceInfo(platform="youtube", title="Example", url="https://www.youtube.com/watch?v=1-Fo8McCD9w", video_id="1-Fo8McCD9w"),
        transcript_source="subtitle", segments=[TranscriptSegment(start_ms=0, end_ms=1000, text="测试字幕")])
    for tool_id in tools.tool_ids():
        assert NoteDocument(transcript=raw, provider=tool_id, analysis=NoteAnalysis(summary="摘要")).provider == tool_id
    with pytest.raises(ValueError):
        NoteDocument(transcript=raw, provider="nope", analysis=NoteAnalysis(summary="摘要"))


def test_make_provider_rejects_unknown_tools_by_listing_the_registry():
    from linkread_desktop.ai.provider import ProviderError, make_provider
    with pytest.raises(ProviderError) as caught:
        make_provider("nope")
    assert ", ".join(tools.tool_ids()) in str(caught.value)


def test_registry_ships_inside_the_frozen_sidecar():
    pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert re.search(r'"linkread_desktop\.ai"\s*=\s*\[[^\]]*"tools\.json"', pyproject)
    bundle = (ROOT / "desktop/scripts/bundle_sidecar.py").read_text(encoding="utf-8")
    assert '"--collect-data", "linkread_desktop.ai"' in bundle
