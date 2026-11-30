# 工具清单机制与设置页分栏 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把「有哪些 AI 工具」从三端各自的硬编码收成一份 JSON 清单，并把「设置 → AI 生成」改成左侧工具列表加右侧详情的分栏。做完后新工具还没进清单，现有三个工具的行为不变。

**Architecture:** `src/linkread_desktop/ai/tools.json` 是唯一一份清单。Python 用 `importlib.resources` 读，Rust 用 `include_str!` 编译期嵌入，前端用带 `with { type: "json" }` 的 import 引入。清单的校验规则三端各实现一遍，共用 `tests/fixtures/ai_tools_registry.json` 下的同一组用例。Rust 的 `Provider` 从枚举改成按清单校验的字符串类型；偏好文件和任务记录的校验改为「必含 Codex、Claude Code，其他 CLI 工具的键可选」。设置页里原来的分段单选按钮换成 `role="radiogroup"` 列表。

**Tech Stack:** Python 3.11+、Rust 1.90+（serde、`LazyLock`）、React 19、TypeScript 5.9、CSS；测试用 pytest、`cargo test`、node:test 加 Vite `ssrLoadModule`；真实页面验证用无头 Chrome。

**Spec:** `docs/superpowers/specs/2026-11-30-ai-tools-design.md`

这是三份计划里的第一份。第二份加通用适配器和 Antigravity、GitHub Copilot、OpenCode 三个工具；第三份按文档加其余六个。本计划结束时清单里只有 `codex`、`claude`、`api`。

## Global Constraints

- 清单文件是 `src/linkread_desktop/ai/tools.json`，本计划里只有 `codex`、`claude`、`api` 三项，顺序就是设置页列表的顺序。
- `id` 匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`，一旦发布不再改。
- 思考深度词表固定为 `minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`ultra`，不加新值。Codex 的档位是 `minimal, low, medium, high, xhigh, max, ultra`，Claude Code 是 `low, medium, high, xhigh, max`，必须和现有常量逐项相同。
- 偏好文件：`paths` 必含 `codex` 和 `claude`；`cli` 出现时必含这两项，字段仍是 `model`、`reasoningEffort`；其他 CLI 工具的键可选，只在非空时写入；清单外的键无效。`provider` 不在清单里时，前端按 `codex` 处理，Rust 拒绝。
- 前端不补全、不去键：内存里的形态就是要写入文件的形态，缺失的键按空值处理。
- Codex、Claude Code、自定义 API 的行为、命令行和限制一字不变。`CodexProvider`、`ClaudeProvider`、`OpenAICompatibleProvider` 不改，现有的 Python 测试一个不改。
- 任务记录和 `note.json` 的 `provider` 接受清单里的 `id`，其余字段不变。
- 字段 id 保持 `<id>-model`、`<id>-path`、`api-url`、`api-model`、`api-token`，从首页「配置 AI 工具」跳转和校验出错跳转靠它们定位。
- 窗口最小 720×580、默认 1060×640；断点是视口宽 916px 和 776px，不用容器查询。绿点只表示找到程序或配置齐全，不表示已登录。
- 前端模块名不能只靠大小写或扩展名区分。
- 在主工作区直接改，不用 worktree。本计划没有提交步骤：改动保持未提交，等用户要求时再提交（提交信息带 `[skip ci]`）。不触发 GitHub Actions。
- 验证命令（仓库根目录）：`.venv/bin/python -m pytest -q`；`npm ci --prefix desktop && cd desktop && npm run build && node --test tests/*.test.mjs`；`cargo test --manifest-path desktop/src-tauri/Cargo.toml`。

## Review Focus

规格隐含、但没有现成测试覆盖、最可能影响使用者的五种情况。每一条都钉在 owning task 的测试里。

1. **手工编辑过的偏好文件在 `paths` 或 `cli` 里带了清单外的键** → 整份按无效处理，读取出错，原文件不被覆盖。（Task 6）
2. **偏好文件或任务记录里的 `provider` 不在清单里** → 前端回落到 Codex，Rust 读和存都拒绝任务记录里的未知 `id`。（Task 6、Task 8）
3. **工具检测结果迟到，盖住用户刚改过的路径** → 仍按新路径显示「正在查找」，不显示旧结果。（Task 10）
4. **720×580 的窗口和英文界面** → 工具列表换成上方标签并正常换行，没有横向滚动，长名称不撑破布局。（Task 10 的浏览器检查）
5. **手工编辑的偏好文件里，新增工具键的值不是字符串**（例如数字）→ 前端丢弃该键照常启动；Rust 把整份文件判为无效，读取出错，不覆盖原文件。（Task 6；前端的部分等清单里有了新工具，在第二份计划里测）

---

### Task 1: 清单文件、共用校验用例、Python 读取

**Files:**
- Create: `src/linkread_desktop/ai/tools.json`
- Create: `src/linkread_desktop/ai/tools.py`
- Create: `tests/fixtures/ai_tools_registry.json`
- Create: `tests/test_ai_tools.py`
- Modify: `pyproject.toml`（`[tool.setuptools.package-data]`）
- Modify: `desktop/scripts/bundle_sidecar.py`（PyInstaller 参数，约第 124 行）

**Interfaces:**
- Produces（`linkread_desktop.ai.tools`）：
  - `EFFORT_VOCABULARY: tuple[str, ...]`
  - `RegistryError(ValueError)`
  - `ToolSpec`，frozen dataclass：`id: str`、`kind: str`（`cli` 或 `api`）、`name: str`、`name_en: str`、`executables: tuple[str, ...] = ()`、`search_dirs: tuple[str, ...] = ()`、`efforts: tuple[str, ...] = ()`
  - `load_registry(text: str) -> tuple[ToolSpec, ...]`，校验失败抛 `RegistryError`
  - `tool_ids() -> tuple[str, ...]`、`cli_tool_ids() -> tuple[str, ...]`、`tool(tool_id: str) -> ToolSpec`（找不到抛 `KeyError`）、`is_tool_id(value: object) -> bool`

清单的校验规则，三端各实现一遍，措辞一致：

1. 顶层是对象，`version` 等于 1，`tools` 是非空数组。
2. 每个工具是对象，键只能来自 `id`、`kind`、`name`、`nameEn`、`executables`、`searchDirs`、`efforts`。
3. `id` 匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`，互不重复。
4. `kind` 是 `cli` 或 `api`。
5. `name` 是非空字符串，不超过 64 个字符。`nameEn` 出现时同理。
6. `kind` 是 `cli` 时：`executables` 是非空数组，每项是非空字符串，不含 `/`，不以 `-` 开头，不超过 255 字节；`searchDirs` 每项是非空字符串，不以 `/` 开头、不以 `/` 结尾，任何一段都不是 `.` 或 `..`；`efforts` 每项都在词表内。
7. `kind` 是 `api` 时：不能有 `executables`、`searchDirs`、`efforts`。
   可选键 `nameEn`、`executables`、`searchDirs`、`efforts` 只要出现就必须是正确的类型，JSON 的 `null` 算无效。
8. 必须恰好有一个 `kind` 为 `api` 的工具，它的 `id` 是 `api`；必须有 `id` 为 `codex` 和 `claude` 的 `cli` 工具。

- [ ] **Step 1: 写清单文件 `src/linkread_desktop/ai/tools.json`**

```json
{
  "version": 1,
  "tools": [
    { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "searchDirs": [], "efforts": ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] },
    { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"], "searchDirs": [], "efforts": ["low", "medium", "high", "xhigh", "max"] },
    { "id": "api", "kind": "api", "name": "自定义 API", "nameEn": "Custom API" }
  ]
}
```

- [ ] **Step 2: 写共用用例 `tests/fixtures/ai_tools_registry.json`**

`valid` 的每一项有 `name`、`ids`、`cliIds`、`tools`。`invalid` 的每一项有 `name`、`tools`，除「unknown top-level version」多一个 `version: 2`。三个语言都把用例拼成 `{"version": <version 或 1>, "tools": <tools>}` 再交给各自的解析函数。

```json
{
  "valid": [
    { "name": "existing tools", "ids": ["codex", "claude", "api"], "cliIds": ["codex", "claude"],
      "tools": [
        { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "searchDirs": [], "efforts": ["minimal", "low"] },
        { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"], "searchDirs": [], "efforts": ["low", "high"] },
        { "id": "api", "kind": "api", "name": "自定义 API", "nameEn": "Custom API" }
      ] },
    { "name": "extra tools keep their order and may list several executables",
      "ids": ["codex", "claude", "api", "tool-x", "cursor"], "cliIds": ["codex", "claude", "tool-x", "cursor"],
      "tools": [
        { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "searchDirs": [], "efforts": ["minimal", "low"] },
        { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"], "searchDirs": [], "efforts": ["low", "high"] },
        { "id": "api", "kind": "api", "name": "自定义 API", "nameEn": "Custom API" },
        { "id": "tool-x", "kind": "cli", "name": "Tool X", "executables": ["toolx"], "searchDirs": [".toolx/bin"], "efforts": [] },
        { "id": "cursor", "kind": "cli", "name": "Cursor", "executables": ["cursor-agent", "agent"], "searchDirs": [], "efforts": ["low", "medium", "high"] }
      ] }
  ],
  "invalid": [
    { "name": "duplicate id", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"] },
      { "id": "codex", "kind": "cli", "name": "Again", "executables": ["again"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "missing codex", "tools": [
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "missing claude", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "missing api", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] } ] },
    { "name": "api kind under another id", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "openai", "kind": "api", "name": "Other" } ] },
    { "name": "api with executables", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API", "executables": ["x"] } ] },
    { "name": "cli without executables", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex" },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "executable with a path separator", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["bin/codex"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "executable starting with a dash", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["-codex"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "effort outside the vocabulary", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "efforts": ["extreme"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "absolute search dir", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "searchDirs": ["/usr/local/bin"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "search dir with a parent segment", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "searchDirs": ["../bin"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "search dir ending with a slash", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "searchDirs": ["bin/"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "unknown kind", "tools": [
      { "id": "codex", "kind": "script", "name": "Codex", "executables": ["codex"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "id with uppercase letters", "tools": [
      { "id": "Codex", "kind": "cli", "name": "Codex", "executables": ["codex"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "empty name", "tools": [
      { "id": "codex", "kind": "cli", "name": "", "executables": ["codex"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "null search dir list", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "searchDirs": null },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "null nameEn", "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"], "nameEn": null },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] },
    { "name": "unknown top-level version", "version": 2, "tools": [
      { "id": "codex", "kind": "cli", "name": "Codex", "executables": ["codex"] },
      { "id": "claude", "kind": "cli", "name": "Claude Code", "executables": ["claude"] },
      { "id": "api", "kind": "api", "name": "自定义 API" } ] }
  ]
}
```

- [ ] **Step 3: 写失败的测试 `tests/test_ai_tools.py`**

```python
import json
import re
from pathlib import Path

import pytest

from linkread_desktop.ai import tools

ROOT = Path(__file__).parent.parent
CASES = json.loads((ROOT / "tests/fixtures/ai_tools_registry.json").read_text(encoding="utf-8"))


def registry_text(case):
    return json.dumps({"version": case.get("version", 1), "tools": case["tools"]}, ensure_ascii=False)


def test_shipped_registry_lists_the_existing_tools_in_order():
    assert tools.tool_ids() == ("codex", "claude", "api")
    assert tools.cli_tool_ids() == ("codex", "claude")
    assert tools.tool("codex").efforts == ("minimal", "low", "medium", "high", "xhigh", "max", "ultra")
    assert tools.tool("claude").efforts == ("low", "medium", "high", "xhigh", "max")
    assert tools.tool("api").kind == "api"
    assert tools.tool("api").name_en == "Custom API"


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


def test_registry_ships_inside_the_frozen_sidecar():
    pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert re.search(r'"linkread_desktop\.ai"\s*=\s*\[[^\]]*"tools\.json"', pyproject)
    bundle = (ROOT / "desktop/scripts/bundle_sidecar.py").read_text(encoding="utf-8")
    assert '"--collect-data", "linkread_desktop.ai"' in bundle
```

- [ ] **Step 4: 运行，确认失败**

Run: `.venv/bin/python -m pytest -q tests/test_ai_tools.py`
Expected: 全部 FAIL 或 ERROR，原因是 `ModuleNotFoundError: linkread_desktop.ai.tools`。

- [ ] **Step 5: 实现 `src/linkread_desktop/ai/tools.py`**

接口见上。`load_registry` 按 Step 1 列的八条规则校验，任何一条不满足都抛 `RegistryError`，消息写明是哪条规则。模块末尾用 `importlib.resources.files("linkread_desktop.ai").joinpath("tools.json").read_text(encoding="utf-8")` 读一次，结果存成模块级常量 `TOOLS`，其余函数都从它取值。

- [ ] **Step 6: 让清单随 sidecar 打包**

`pyproject.toml` 的 `[tool.setuptools.package-data]` 下加一行 `"linkread_desktop.ai" = ["tools.json"]`。`desktop/scripts/bundle_sidecar.py` 的 PyInstaller 参数里，在 `"--collect-data", "linkread_desktop.renderers",` 后面加 `"--collect-data", "linkread_desktop.ai",`。

- [ ] **Step 7: 运行，确认通过**

Run: `.venv/bin/python -m pytest -q tests/test_ai_tools.py`
Expected: PASS，共 24 条。

---

### Task 2: Python 侧改用清单

**Files:**
- Modify: `src/linkread_desktop/desktop.py`（`main()` 里建 parser 的部分，约 925-1001 行；`make_provider` 调用约 1039-1044 行不用动）
- Modify: `src/linkread_desktop/ai/models.py:93`
- Modify: `src/linkread_desktop/ai/provider.py:215-225`（`make_provider`）
- Modify: `src/linkread_desktop/ai/provider.py:1-4`（模块说明）
- Test: `tests/test_ai_tools.py`

**Interfaces:**
- Consumes: Task 1 的 `tool_ids()`、`is_tool_id()`。
- Produces: `desktop.build_parser() -> argparse.ArgumentParser`，内容是现在 `main()` 里建 parser 的那段，原样搬出；`main()` 改成 `args = build_parser().parse_args()`。
- Produces: `NoteDocument.provider` 的类型从 `Literal["codex", "claude", "api"]` 改成 `str`，校验规则是 `is_tool_id(value)`，不满足时抛 `ValueError("unknown AI tool")`。

- [ ] **Step 1: 写失败的测试**（追加到 `tests/test_ai_tools.py`）

```python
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
    assert "、".join(tools.tool_ids()) in str(caught.value)
```

文件顶部补 `import argparse`。

- [ ] **Step 2: 运行，确认失败**

Run: `.venv/bin/python -m pytest -q tests/test_ai_tools.py`
Expected: 新增三条 FAIL（`AttributeError: module 'linkread_desktop.desktop' has no attribute 'build_parser'` 等）。

- [ ] **Step 3: 改 `desktop.py`、`models.py`、`provider.py`**

- `desktop.py`：把 `main()` 里从 `parser = argparse.ArgumentParser(...)` 到最后一个 `commands.add_parser(...)`/`add_argument` 的部分搬进 `build_parser()`。`generate` 的 `--provider` 改成 `choices=tool_ids(), default="codex"`。
- `models.py`：`provider: str`，加一个 `@field_validator("provider")`，值不在清单里就抛 `ValueError("unknown AI tool")`。
- `provider.py`：`make_provider` 最后一行改成 `raise ProviderError(f"--provider 仅支持 {'、'.join(tool_ids())}")`。模块说明第 2 到 4 行补一句：其他本机工具由 `agent_cli` 按同一清单接入（`agent_cli` 在第二份计划里创建，这里只改文字）。

- [ ] **Step 4: 运行，确认通过**

Run: `.venv/bin/python -m pytest -q`
Expected: 全部 PASS，现有测试一条不改。

---

### Task 3: Rust 清单模块

**Files:**
- Create: `desktop/src-tauri/src/tools.rs`
- Modify: `desktop/src-tauri/src/main.rs`（顶部 `mod` 列表，约第 5 行 `mod cli_models;` 旁加 `mod tools;`）
- Test: `desktop/src-tauri/src/tools.rs` 的 `#[cfg(test)] mod tests`

**Interfaces:**
- Produces（`crate::tools`）：
  - `pub const EFFORT_VOCABULARY: &[&str]`
  - `pub enum ToolKind { Cli, Api }`，`Clone, Debug, PartialEq, Eq`
  - `pub struct ToolSpec { pub id: String, pub kind: ToolKind, pub name: String, pub name_en: String, pub executables: Vec<String>, pub search_dirs: Vec<String>, pub efforts: Vec<String> }`，`Clone, Debug, PartialEq, Eq`
  - `pub struct Registry`，`Clone, Debug, PartialEq, Eq`，方法：`parse(text: &str) -> Result<Registry, String>`、`get(&self, id: &str) -> Option<&ToolSpec>`、`ids(&self) -> Vec<&str>`、`cli_tools(&self) -> impl Iterator<Item = &ToolSpec>`、`is_tool_id(&self, id: &str) -> bool`
  - `pub static REGISTRY: LazyLock<Registry>`，内容是 `Registry::parse(include_str!("../../../src/linkread_desktop/ai/tools.json")).expect("tools.json is valid")`
- 校验规则与 Task 1 列的八条相同。

- [ ] **Step 1: 写失败的测试**（`tools.rs` 末尾）

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn case_text(case: &Value) -> String {
        json!({"version": case.get("version").unwrap_or(&json!(1)), "tools": case["tools"]}).to_string()
    }

    #[test]
    fn embedded_registry_is_valid_and_lists_the_existing_tools() {
        assert_eq!(REGISTRY.ids(), vec!["codex", "claude", "api"]);
        let codex = REGISTRY.get("codex").unwrap();
        assert_eq!(codex.kind, ToolKind::Cli);
        assert_eq!(codex.efforts, vec!["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
        assert_eq!(REGISTRY.get("claude").unwrap().efforts, vec!["low", "medium", "high", "xhigh", "max"]);
        assert_eq!(REGISTRY.get("api").unwrap().kind, ToolKind::Api);
        assert_eq!(REGISTRY.get("api").unwrap().name_en, "Custom API");
        assert!(REGISTRY.is_tool_id("api") && !REGISTRY.is_tool_id("Codex"));
    }

    #[test]
    fn shared_registry_cases_parse_or_are_rejected() {
        let cases: Value = serde_json::from_str(include_str!("../../../tests/fixtures/ai_tools_registry.json")).unwrap();
        for case in cases["valid"].as_array().unwrap() {
            let registry = Registry::parse(&case_text(case))
                .unwrap_or_else(|error| panic!("{}: {error}", case["name"]));
            assert_eq!(serde_json::to_value(registry.ids()).unwrap(), case["ids"], "{}", case["name"]);
            let cli: Vec<&str> = registry.cli_tools().map(|tool| tool.id.as_str()).collect();
            assert_eq!(serde_json::to_value(cli).unwrap(), case["cliIds"], "{}", case["name"]);
        }
        for case in cases["invalid"].as_array().unwrap() {
            assert!(Registry::parse(&case_text(case)).is_err(), "{}", case["name"]);
        }
    }
}
```

- [ ] **Step 2: 运行，确认编译失败**

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml tools::`
Expected: 编译错误，找不到 `tools` 模块。

- [ ] **Step 3: 实现 `tools.rs`**

用 `serde_json::Value` 手写校验，不用 derive 反序列化：清单是三端共用的数据，规则以 Task 1 的八条为准。`ids()` 按 `tools` 数组顺序返回。

- [ ] **Step 4: 运行，确认通过**

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml tools::`
Expected: `test result: ok. 2 passed`。

---

### Task 4: 工具查找按清单进行

**Files:**
- Modify: `desktop/src-tauri/src/sidecar.rs:530-542`
- Modify: `desktop/src-tauri/src/sidecar.rs:918`、`desktop/src-tauri/src/main.rs:79`（调用处改成传引用）
- Modify: `desktop/src-tauri/src/cli_models.rs:141-143`（`home_dir` 改成 `pub(crate)`）
- Test: `desktop/src-tauri/src/sidecar.rs` 文件末尾的测试模块（新建）

**Interfaces:**
- Consumes: Task 3 的 `ToolSpec`、`REGISTRY`、`ToolKind`。
- Produces（`crate::sidecar`）：
  - `pub fn tool_path(provider: &Provider, custom: &str) -> Option<PathBuf>`，参数从按值改成按引用
  - `pub(crate) fn tool_path_in(spec: &ToolSpec, custom: &str, search: Vec<PathBuf>, home: Option<PathBuf>) -> Option<PathBuf>`：`kind` 是 `Api` 返回 `None`；`custom` 去空白后非空就只看它是不是可执行文件；否则**先按 `executables` 的顺序**，每个名字依次在 `search` 加上 `home` 下各个 `search_dirs` 里找第一个可执行文件。
- 这一步 `Provider` 还是三变体的枚举。`tool_path` 的函数体写成 `crate::tools::REGISTRY.get(provider.command()).and_then(|spec| tool_path_in(spec, custom, command_paths(), home_dir()))`，三个变体的 `command()` 返回值正好是各自的 `id`。Task 5 再把 `command()` 换掉。

- [ ] **Step 1: 写失败的测试**（`sidecar.rs` 文件末尾）

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::Path};

    fn executable_at(path: &Path) {
        fs::write(path, "#!/bin/sh\n").unwrap();
        let mut permissions = fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(path, permissions).unwrap();
    }

    #[test]
    fn tool_path_uses_search_dirs_and_tries_executable_names_in_order() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".toolx/bin");
        fs::create_dir_all(&bin).unwrap();
        executable_at(&bin.join("toolx"));
        executable_at(&bin.join("cursor-agent"));
        executable_at(&bin.join("agent"));
        let registry = crate::tools::Registry::parse(
            r#"{"version":1,"tools":[
                {"id":"codex","kind":"cli","name":"Codex","executables":["codex"]},
                {"id":"claude","kind":"cli","name":"Claude Code","executables":["claude"]},
                {"id":"api","kind":"api","name":"API"},
                {"id":"tool-x","kind":"cli","name":"Tool X","executables":["toolx"],"searchDirs":[".toolx/bin"]},
                {"id":"cursor","kind":"cli","name":"Cursor","executables":["cursor-agent","agent"],"searchDirs":[".toolx/bin"]}]}"#,
        )
        .unwrap();
        let none = Vec::new();
        assert_eq!(
            tool_path_in(registry.get("tool-x").unwrap(), "", none.clone(), Some(home.path().to_path_buf())),
            Some(bin.join("toolx"))
        );
        assert_eq!(
            tool_path_in(registry.get("cursor").unwrap(), "", none.clone(), Some(home.path().to_path_buf())),
            Some(bin.join("cursor-agent"))
        );
        assert_eq!(tool_path_in(registry.get("api").unwrap(), "", none.clone(), None), None);
        assert_eq!(tool_path_in(registry.get("tool-x").unwrap(), "", none, None), None);

        let custom = home.path().join("chosen");
        executable_at(&custom);
        assert_eq!(
            tool_path_in(registry.get("tool-x").unwrap(), custom.to_str().unwrap(), Vec::new(), None),
            Some(custom)
        );
        assert_eq!(
            tool_path_in(registry.get("tool-x").unwrap(), "/nonexistent/toolx", Vec::new(), None),
            None
        );
    }
}
```

- [ ] **Step 2: 运行，确认失败**

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml tool_path`
Expected: 编译错误，找不到 `tool_path_in`。

- [ ] **Step 3: 实现**

`tool_path` 按 Interfaces 里的写法转调 `tool_path_in`，两处调用改成传引用。`command_paths()` 和 `home_dir()` 的内容不变。

- [ ] **Step 4: 运行，确认通过**

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml`
Expected: 全部 PASS。

---

### Task 5: `Provider` 改成按清单校验的类型

**Files:**
- Modify: `desktop/src-tauri/src/types.rs:201-217`
- Modify: `desktop/src-tauri/src/cli_models.rs:53-59`、`549-568`、`715-728`
- Modify: `desktop/src-tauri/src/main.rs:71-95`（`check_tool`、`list_cli_models`）、`2755-2840`（用到 `Provider::Codex` 等的测试）
- Modify: `desktop/src-tauri/src/sidecar.rs:530-533`、`894-1009`
- Test: `desktop/src-tauri/src/types.rs` 文件末尾（新建测试模块）、`cli_models.rs` 既有测试

**Interfaces:**
- Consumes: Task 3 的 `REGISTRY`、`ToolSpec`；Task 4 的 `tool_path_in`。
- Produces（`crate::types`）：
  ```rust
  #[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
  #[serde(try_from = "String")]
  pub struct Provider(String);

  impl Provider {
      pub fn parse(id: &str) -> Result<Self, String>;   // 不在清单里就 Err
      pub fn id(&self) -> &str;
      pub fn spec(&self) -> &'static ToolSpec;
      pub fn is_api(&self) -> bool;
  }
  impl TryFrom<String> for Provider { type Error = String; /* 调用 parse */ }
  impl std::fmt::Display for Provider { /* 写 id */ }
  ```
  删除 `Provider::command()`。
- Produces（`crate::cli_models`）：
  - `pub fn valid_reasoning_effort(provider: &Provider, effort: &str) -> bool`：`api` 只接受空串；其他工具要求 `effort` 在该工具的 `efforts` 里。
  - `pub fn list_models(provider: &Provider) -> CliModelCatalog`：`id()` 是 `codex`、`claude` 时照旧；其他工具返回 `{ models: vec![], default_model: None, default_effort: None, supported_efforts: vec![], source: "builtin" }`。
  - 常量 `CODEX_EFFORTS`、`CLAUDE_EFFORTS` 保留，解析缓存时还要用。
- Produces（`crate::sidecar`）：`tool_path` 的函数体改成 `tool_path_in(provider.spec(), custom, command_paths(), home_dir())`；`configure_generation_with_resume` 的参数是 `provider: &Provider`，`command.args(["generate", "--provider", provider.id()])`，`matches!(provider, Provider::Api)` 换成 `provider.is_api()`，`valid_reasoning_effort` 传引用。
- Produces（`crate::main`）：`check_tool(provider: Provider, executable: String, ...)` 签名不变，`key_available` 改成按 `provider.id()` 分支：`"api"` 读 Token 是否存在，`"claude"` 调 `claude_auth_available()`，其他一律 `true`。

- [ ] **Step 1: 写失败的测试**（`types.rs` 文件末尾）

```rust
#[cfg(test)]
mod provider_tests {
    use super::Provider;

    #[test]
    fn provider_deserializes_only_registry_ids() {
        assert_eq!(serde_json::from_str::<Provider>("\"codex\"").unwrap().id(), "codex");
        assert!(serde_json::from_str::<Provider>("\"api\"").unwrap().is_api());
        assert!(!serde_json::from_str::<Provider>("\"claude\"").unwrap().is_api());
        for bad in ["\"nope\"", "\"Codex\"", "\"\"", "42"] {
            assert!(serde_json::from_str::<Provider>(bad).is_err(), "{bad}");
        }
        assert_eq!(Provider::parse("claude").unwrap().spec().executables, vec!["claude"]);
        assert_eq!(Provider::parse("claude").unwrap().to_string(), "claude");
    }
}
```

在 `cli_models.rs` 既有测试 `model_and_effort_validators_reject_flags_and_unknown_efforts` 末尾追加：

```rust
        let api = Provider::parse("api").unwrap();
        let codex = Provider::parse("codex").unwrap();
        let claude = Provider::parse("claude").unwrap();
        assert!(valid_reasoning_effort(&api, ""));
        assert!(!valid_reasoning_effort(&api, "low"));
        assert!(valid_reasoning_effort(&codex, "ultra"));
        assert!(!valid_reasoning_effort(&claude, "ultra"));
        assert_eq!(list_models(&api).source, "builtin");
```

该测试里原有的 `Provider::Codex`、`Provider::Claude` 改成 `Provider::parse("codex").unwrap()`、`Provider::parse("claude").unwrap()`。`main.rs` 2755-2840 行的测试同样替换：`Provider::Codex` → `Provider::parse("codex").unwrap()`，`Provider::Claude` → `Provider::parse("claude").unwrap()`，`Provider::Api` → `Provider::parse("api").unwrap()`。这些测试的断言一个不改。

- [ ] **Step 2: 运行，确认编译失败**

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml`
Expected: 编译错误（`Provider::Codex` 等不存在）。

- [ ] **Step 3: 实现**

按 Interfaces 改 `types.rs`、`cli_models.rs`、`main.rs`、`sidecar.rs`，直到编译通过。`generate` 命令和 `generation_command` 里 `provider` 一律按引用往下传。

- [ ] **Step 4: 运行，确认通过**

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml`
Expected: 全部 PASS，包括 Task 4 的查找测试和 `main.rs` 里断言 `--provider codex`、`--provider claude` 参数的测试。

---

### Task 6: 偏好文件与任务记录的校验

**Files:**
- Modify: `desktop/src-tauri/src/durable_state.rs:136`、`187-207`（`validate_journal` 及任务记录的 `settings`）、`350-433`（`validate_preferences`）
- Test: `desktop/src-tauri/src/durable_state.rs` 测试模块

**Interfaces:**
- Consumes: Task 3 的 `Registry`。
- Produces（`crate::durable_state`）：
  - `pub fn validate_preferences(value: &Value) -> Result<()>`，内部调 `validate_preferences_in(&crate::tools::REGISTRY, value)`
  - `pub(crate) fn validate_preferences_in(registry: &Registry, value: &Value) -> Result<()>`
  - `pub fn validate_journal(value: &Value) -> Result<()>`，内部调 `validate_journal_in(&crate::tools::REGISTRY, value)`
  - `pub(crate) fn validate_journal_in(registry: &Registry, value: &Value) -> Result<()>`
- 规则：
  - `preferences.provider` 必须是清单里的 `id`。
  - `paths`：每个键都是 `cli` 工具的 `id`，必含 `codex`、`claude`，值仍是 `text(&value, 4096)`。
  - `cli`：每个键都是 `cli` 工具的 `id`，必含 `codex`、`claude`；每项字段仍是 `model`、`reasoningEffort`，检查不变。
  - 任务记录的 `settings.provider` 必须是清单里的 `id`。
- 错误文案不变。

- [ ] **Step 1: 写失败的测试**（`durable_state.rs` 测试模块）

```rust
    const EXTRA_TOOLS: &str = r#"{"version":1,"tools":[
        {"id":"codex","kind":"cli","name":"Codex","executables":["codex"]},
        {"id":"claude","kind":"cli","name":"Claude Code","executables":["claude"]},
        {"id":"api","kind":"api","name":"API"},
        {"id":"tool-x","kind":"cli","name":"Tool X","executables":["toolx"]}]}"#;

    fn preferences(provider: &str) -> Value {
        json!({
            "version": 1,
            "preferences": {
                "provider": provider,
                "paths": {"codex": "", "claude": ""},
                "api": {"baseUrl": "https://api.example.com/v1", "model": "m"},
                "asr": {"enabled": false, "reuseToken": false, "baseUrl": "https://dashscope.aliyuncs.com/api/v1",
                        "model": "paraformer-v2", "maxMinutes": 120, "chunkMinutes": 5, "ffmpegPath": ""}
            }
        })
    }

    #[test]
    fn preferences_accept_extra_cli_tool_keys_and_reject_everything_else() {
        let registry = crate::tools::Registry::parse(EXTRA_TOOLS).unwrap();
        let mut value = preferences("tool-x");
        assert!(validate_preferences_in(&registry, &value).is_ok());
        value["preferences"]["paths"]["tool-x"] = json!("/usr/local/bin/toolx");
        value["preferences"]["cli"] = json!({
            "codex": {"model": "", "reasoningEffort": ""}, "claude": {"model": "", "reasoningEffort": ""},
            "tool-x": {"model": "", "reasoningEffort": "high"}});
        assert!(validate_preferences_in(&registry, &value).is_ok());

        let mut bad = value.clone();
        bad["preferences"]["paths"]["nope"] = json!("");
        assert!(validate_preferences_in(&registry, &bad).is_err());
        let mut bad = value.clone();
        bad["preferences"]["paths"]["api"] = json!("");
        assert!(validate_preferences_in(&registry, &bad).is_err());
        let mut bad = value.clone();
        bad["preferences"]["paths"]["tool-x"] = json!(5);
        assert!(validate_preferences_in(&registry, &bad).is_err());
        let mut bad = value.clone();
        bad["preferences"]["cli"]["tool-x"]["reasoningEffort"] = json!("extreme");
        assert!(validate_preferences_in(&registry, &bad).is_err());
        let mut bad = value.clone();
        bad["preferences"]["cli"].as_object_mut().unwrap().remove("claude");
        assert!(validate_preferences_in(&registry, &bad).is_err());
        assert!(validate_preferences_in(&registry, &preferences("nope")).is_err());
        assert!(validate_preferences_in(&registry, &preferences("Codex")).is_err());
        // 没碰过新工具的文件和现在完全一样
        assert!(validate_preferences_in(&registry, &preferences("codex")).is_ok());
    }

    #[test]
    fn task_journal_settings_accept_any_registry_tool_id() {
        let registry = crate::tools::Registry::parse(EXTRA_TOOLS).unwrap();
        let mut journal: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/task-journal.json")).unwrap();
        journal["tasks"].as_array_mut().unwrap().truncate(1);
        let settings = &mut journal["tasks"][0]["settings"];
        settings["provider"] = json!("tool-x");
        assert!(validate_journal_in(&registry, &journal).is_ok());
        journal["tasks"][0]["settings"]["provider"] = json!("nope");
        assert!(validate_journal_in(&registry, &journal).is_err());
    }
```

`desktop/tests/fixtures/task-journal.json` 里只有一条任务，`settings` 字段齐全，2026-11-30 核对过。

- [ ] **Step 2: 运行，确认失败**

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml durable_state::tests::preferences_accept`
Expected: 编译错误，找不到 `validate_preferences_in`。

- [ ] **Step 3: 实现并让 `validate_preferences`、`validate_journal` 转调**

`fields()` 只支持固定白名单，这里改写成显式循环：`as_object()` 后逐个检查键是否 `registry.is_tool_id(key)` 且对应工具的 `kind` 是 `Cli`，再检查必含的两个键。既有的 `paths`、`cli` 值检查原样保留。

- [ ] **Step 4: 运行，确认通过**

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml`
Expected: 全部 PASS，包括 `preferences_round_trip_and_reject_secret_keys`。

---

### Task 7: 前端清单模块

**Files:**
- Create: `desktop/src/aiTools.ts`
- Create: `desktop/tests/aiTools.test.mjs`
- Modify: `desktop/tsconfig.json`（加 `"resolveJsonModule": true`）
- Modify: `desktop/src/api.ts:4`、`72`、`146`
- Modify: `desktop/src/cliModels.ts:1-49`、`89-121`、`149-161`

**Interfaces:**
- Produces（`./aiTools`）：
  ```ts
  export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"
  export const EFFORT_VOCABULARY: readonly ReasoningEffort[]
  export type AiTool = {
    id: Provider; kind: "cli" | "api"; name: string; nameEn?: string
    executables?: string[]; searchDirs?: string[]; efforts?: ReasoningEffort[]
  }
  export function parseAiToolRegistry(text: string): AiTool[]   // 规则同 Task 1 的八条，不满足抛 Error
  export const aiTools: readonly AiTool[]                      // parseAiToolRegistry(JSON.stringify(清单))
  export const providers = ["codex", "claude", "api"] as const
  export type Provider = (typeof providers)[number]
  export type CliProvider = Exclude<Provider, "api">
  export const cliTools: readonly AiTool[]                     // aiTools 里 kind 为 "cli" 的
  export function isProvider(value: unknown): value is Provider
  export function toolOf(provider: Provider): AiTool
  export const providerNames: Readonly<Record<Provider, string>>   // 取值时按 locale() 选 name 或 nameEn
  ```
  `id` 在类型上标成 `Provider`，是为了 `providerNames[tool.id]`、`paths[tool.id]` 能直接索引。`parseAiToolRegistry` 并不依赖这个类型：共用用例里有 `tool-x`、`cursor` 这种不在联合类型里的 `id`，解析函数照常返回它们。
- `api.ts`：`export type { Provider } from "./aiTools"`、`export { providerNames } from "./aiTools"`，删掉自己的 `Provider` 类型和 `providerNames` 常量。
- `cliModels.ts`：`CliReasoningEffort` 改成 `"" | ReasoningEffort`；`export type { CliProvider, Provider } from "./aiTools"`；常量 `providerReasoningEfforts` 改成函数 `export function providerReasoningEfforts(provider: CliProvider): readonly NonEmptyReasoningEffort[]`，从 `toolOf(provider).efforts` 取；`effortsForSelection` 的兜底返回值改成 `providerReasoningEfforts(provider)`；`builtinCliCatalog` 对 `codex`、`claude` 照旧，其他工具返回 `supportedEfforts` 为该工具档位、`models` 为空的目录。
- JSON 引入写成 `import registry from "../../src/linkread_desktop/ai/tools.json" with { type: "json" }`。Node 的类型剥离、Vite SSR、`vite build`、`tsc` 和测试夹具用的 esbuild 五条路都在 2026-11-30 试过。

- [ ] **Step 1: 写失败的测试 `desktop/tests/aiTools.test.mjs`**

```js
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { aiTools, cliTools, isProvider, parseAiToolRegistry, providerNames, providers, toolOf } from "../src/aiTools.ts"
import { setLocale } from "../src/language.ts"

const cases = JSON.parse(readFileSync(new URL("../../tests/fixtures/ai_tools_registry.json", import.meta.url), "utf8"))
const text = c => JSON.stringify({ version: c.version ?? 1, tools: c.tools })

test("the hand-written provider list matches the registry order", () => {
  assert.deepEqual(providers, aiTools.map(t => t.id))
  assert.deepEqual(providers, ["codex", "claude", "api"])
  assert.deepEqual(cliTools.map(t => t.id), ["codex", "claude"])
})

for (const c of cases.valid) test(`shared valid registry: ${c.name}`, () => {
  const tools = parseAiToolRegistry(text(c))
  assert.deepEqual(tools.map(t => t.id), c.ids)
  assert.deepEqual(tools.filter(t => t.kind === "cli").map(t => t.id), c.cliIds)
})

for (const c of cases.invalid) test(`shared invalid registry: ${c.name}`, () => {
  assert.throws(() => parseAiToolRegistry(text(c)))
})

test("provider names follow the interface language", () => {
  setLocale("zh-CN")
  assert.equal(providerNames.api, "自定义 API")
  assert.equal(providerNames.claude, "Claude Code")
  setLocale("en")
  assert.equal(providerNames.api, "Custom API")
  assert.equal(providerNames.codex, "Codex")
  setLocale("zh-CN")
})

test("isProvider and toolOf work on registry ids only", () => {
  assert.equal(isProvider("codex"), true)
  assert.equal(isProvider("Codex"), false)
  assert.equal(isProvider("nope"), false)
  assert.equal(toolOf("api").kind, "api")
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `cd desktop && node --test tests/aiTools.test.mjs`
Expected: FAIL，找不到 `../src/aiTools.ts`。

- [ ] **Step 3: 实现 `aiTools.ts`，改 `api.ts`、`cliModels.ts`、`tsconfig.json`**

- [ ] **Step 4: 运行，确认通过**

Run: `cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 构建成功；`aiTools.test.mjs` 全部 PASS；其余测试里凡是比较 Codex、Claude Code 档位的断言原样通过。

---

### Task 8: 前端的偏好类型、归一化和校验

**Files:**
- Modify: `desktop/src/settingsState.ts:10-17`（`Preferences`）、`113-130`（`normalizedCli`、`hasCliValues`）、`61-62`（`SettingsField`）、`191-196`（`validatePath`）、`255-275`（`validateSettingsDraft`）
- Modify: `desktop/src/cliModels.ts`（`CliPreferences`、`loadCliPreferences`）
- Modify: `desktop/src/taskJournal.ts:102`
- Modify: `desktop/src/generationSettings.ts:55-61`、`72-74`
- Modify: `desktop/src/main.tsx:94-124`、`113`、`904-905`、`1129-1134`、`1402-1404`
- Test: `desktop/tests/settingsState.test.mjs`

**Interfaces:**
- Consumes: Task 7 的 `cliTools`、`isProvider`、`providerNames`、`CliProvider`。
- Produces（`./settingsState`）：
  ```ts
  type ExtraCliProvider = Exclude<CliProvider, "codex" | "claude">
  export type Preferences = {
    provider: Provider
    paths: { codex: string; claude: string } & Partial<Record<ExtraCliProvider, string>>
    cli?: { codex: CliModelSettings; claude: CliModelSettings } & Partial<Record<ExtraCliProvider, CliModelSettings>>
    api: { baseUrl: string; model: string }
    asr: AsrOptions
    youtubeCookies?: YoutubeCookieOptions
  }
  export type SettingsField = "provider" | `${CliProvider}-path` | `${CliProvider}-model` | `${CliProvider}-effort`
    | "api-url" | "api-model" | "api-token" | "asr-token" | "asr-url" | "asr-model" | "asr-max-minutes" | "asr-chunk-minutes" | "ffmpeg-path"
    | "youtube-cookie-mode" | "youtube-cookie-browser" | "youtube-cookie-file"
  export function defaultPreferences(): Preferences
  export function normalizePreferences(raw: unknown): Preferences          // 从 main.tsx 搬来
  export function loadExtraCliPaths(raw: unknown): Partial<Record<ExtraCliProvider, string>>
  ```
- `normalizePreferencesObject` 从 `main.tsx` 搬到 `settingsState.ts` 并改名 `normalizePreferences`；`defaultPreferences` 一并搬过来。`main.tsx` 改成从 `./settingsState` 引入这两个函数。
- `normalizedCli` 和 `loadCliPreferences`：`codex`、`claude` 照旧；对 `cliTools` 里其余每个工具，输入里有这一项且模型或档位非空才保留，否则丢弃。输入里清单外的键一律丢弃。
- `validatePath` 的工具名从 `providerNames` 取：`field` 去掉 `-path` 后缀就是 `id`。
- `validateSettingsDraft` 开头的 `["api", "codex", "claude"].includes(...)` 换成 `isProvider(preferences.provider)`；`paths[preferences.provider]`、`cli[preferences.provider]` 的取值方式不变。
- `taskJournal.ts:102`：`isProvider(source.provider)`。
- `generationSettings.ts`、`main.tsx`：`preferences.paths[provider]` 统一写成 `preferences.paths[provider] ?? ""`；`main.tsx:113` 改成 `isProvider(saved.provider) ? saved.provider : "codex"`（搬进 `normalizePreferences` 后自然处理）。

- [ ] **Step 1: 写失败的测试**（追加到 `desktop/tests/settingsState.test.mjs`，import 里补 `defaultPreferences, loadExtraCliPaths, normalizePreferences`）

```js
test("preferences fall back to Codex and drop values that are not registry tools", () => {
  const legacy = { provider: "claude", paths: { codex: "/usr/local/bin/codex", claude: "" }, api: { baseUrl: "https://x.example/v1", model: "m" } }
  const normalized = normalizePreferences(legacy)
  assert.equal(normalized.provider, "claude")
  assert.deepEqual(normalized.paths, { codex: "/usr/local/bin/codex", claude: "" })
  assert.deepEqual(normalizePreferences({ provider: "nope", paths: { codex: "", claude: "", toolx: "/x", api: "/y" } }).provider, "codex")
  assert.deepEqual(loadExtraCliPaths({ codex: "", claude: "", toolx: "/x" }), {})
  assert.deepEqual(loadExtraCliPaths({ codex: "", claude: "" }), {})
  assert.deepEqual(defaultPreferences().paths, { codex: "", claude: "" })
  assert.deepEqual(loadCliPreferences({ codex: { model: "opus" }, claude: {}, nope: { model: "x" } }), {
    codex: { model: "opus", reasoningEffort: "" }, claude: { model: "", reasoningEffort: "" },
  })
})
```

`loadCliPreferences` 从 `../src/cliModels.ts` 引入。这一条测不到「值不是字符串的新增键」，因为清单里现在只有两个 CLI 工具；那一种情况留给第二份计划。

- [ ] **Step 2: 运行，确认失败**

Run: `cd desktop && node --test tests/settingsState.test.mjs`
Expected: 新增一条 FAIL，`normalizePreferences` 等不是 `settingsState.ts` 的导出。

- [ ] **Step 3: 实现**

- [ ] **Step 4: 运行，确认通过**

Run: `cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 构建成功；全部 PASS，原有的 `settingsState`、`cliModels`、`generationSettings`、`taskJournal`、`stageCRegressions`、`homePresentation` 测试不改断言。

---

### Task 9: 设置页的工具列表

**Files:**
- Modify: `desktop/src/Settings.tsx:40-46`（`tabForField` 不动）、`318-339`（`chooseExecutable` 的参数类型）、`599-701`（AI 面板）
- Modify: `desktop/src/settingsState.ts`（`neighborSettingsTab` 改成泛型）
- Modify: `desktop/src/settings.css:106-155`（删 `.settings-provider` 规则）、`714-746`（两个断点）
- Test: `desktop/tests/settingsLayout.test.mjs`

**Interfaces:**
- Consumes: Task 7 的 `aiTools`、`providers`、`providerNames`、`CliProvider`。
- Produces（`./settingsState`）：`neighborSettingsTab<T extends string>(order: ReadonlyArray<T>, current: T, key: string): T | undefined`，行为不变，只是能用于任何字符串列表。
- Produces（`Settings.tsx` 的 AI 面板）：
  ```tsx
  <div className="ai-split">
    <div className="ai-tool-list" id="provider" role="radiogroup" aria-label={tr("默认 AI 工具")} onKeyDown={onToolKeyDown}>
      {aiTools.map(tool => <button id={`ai-tool-${tool.id}`} type="button" role="radio"
        aria-checked={provider === tool.id} tabIndex={provider === tool.id ? 0 : -1}
        className={`ai-tool${provider === tool.id ? " is-active" : ""}${found ? " is-found" : ""}`}
        disabled={disabled} onClick={() => selectProvider(tool.id)}>
        <span className="ai-tool-icon" data-tool={tool.id} aria-hidden="true">{initials}</span>
        <span className="ai-tool-label">{providerNames[tool.id]}</span>
        <span className="ai-tool-dot" aria-hidden="true" />
      </button>)}
    </div>
    <div className="ai-tool-detail" id={`ai-tool-panel-${provider}`}>{/* 原来的字段，一字不改 */}</div>
  </div>
  ```
  `selectProvider(id)` 就是现在的 `update(current => ({ ...current, preferences: { ...current.preferences, provider: id } }), true)`，外面加一层：`id === provider` 时直接返回。原来的单选按钮在已选中的项上不会触发 `onChange`，所以再点一次已选中的行不能清掉连接测试的结果和校验错误。`onToolKeyDown` 用 `neighborSettingsTab(providers, provider, event.key)`，有结果就 `preventDefault`、`selectProvider`、把焦点移到 `#ai-tool-<id>`。
- 本任务里 `found` 恒为 `false`，状态点在 Task 10 接上。

- [ ] **Step 1: 写失败的测试**（追加到 `desktop/tests/settingsLayout.test.mjs`）

```js
test("the AI section lists every tool as a radio and shows only the selected tool's fields", () => {
  const html = renderSettings("ai")
  const group = html.match(/<div class="ai-tool-list"[^>]*>/)?.[0]
  assert.ok(group)
  assert.match(group, /role="radiogroup"/)
  assert.match(group, /aria-label="默认 AI 工具"/)
  const rows = [...html.matchAll(/<button id="ai-tool-([a-z-]+)"([^>]*)>/g)]
  assert.deepEqual(rows.map(match => match[1]), ["codex", "claude", "api"])
  assert.deepEqual(rows.filter(match => /aria-checked="true"/.test(match[2])).map(match => match[1]), ["codex"])
  assert.deepEqual(rows.filter(match => /tabindex="0"/.test(match[2])).map(match => match[1]), ["codex"])
  assert.match(html, /id="codex-model"/)
  assert.match(html, /id="codex-path"/)
  assert.doesNotMatch(html, /id="claude-path"/)
  assert.doesNotMatch(html, /id="api-token"/)
  assert.doesNotMatch(html, /class="settings-provider"/)
})

test("selecting another tool shows its fields instead", () => {
  const claude = renderToStaticMarkup(createElement(Settings, { ...base,
    preferences: { ...base.preferences, provider: "claude" } }))
  assert.match(claude, /<button id="ai-tool-claude"[^>]*aria-checked="true"/)
  assert.match(claude, /id="claude-path"/)
  assert.doesNotMatch(claude, /id="codex-path"/)
  const api = renderToStaticMarkup(createElement(Settings, { ...base, preferences: { ...base.preferences, provider: "api" } }))
  assert.match(api, /<button id="ai-tool-api"[^>]*aria-checked="true"/)
  assert.match(api, /id="api-token"/)
  assert.doesNotMatch(api, /id="codex-model"/)
})

test("the tool list sits before the detail inside the AI card and stays put while the content scrolls", () => {
  const html = renderSettings("ai")
  assert.notEqual(html.indexOf('class="ai-split"'), -1)
  assert.ok(html.indexOf('class="ai-split"') < html.indexOf('class="ai-tool-detail"'))
  const css = readFileSync(new URL("../src/settings.css", import.meta.url), "utf8")
  assert.match(css, /\.ai-split\s*\{[^}]*grid-template-columns:\s*216px minmax\(0, 1fr\)/)
  assert.match(css, /\.ai-tool-list\s*\{[^}]*position:\s*sticky/)
  assert.doesNotMatch(css, /\.settings-provider\b/)
})
```

`renderToStaticMarkup`、`createElement` 在该文件里已经引入。正则要求 `<button>` 的第一个属性就是 `id`，JSX 里照这个顺序写，和现有 `.settings-tab` 一致。

- [ ] **Step 2: 运行，确认失败**

Run: `cd desktop && node --test tests/settingsLayout.test.mjs`
Expected: 新增三条 FAIL（找不到 `ai-tool-list`）。

- [ ] **Step 3: 实现**

- `Settings.tsx`：删掉卡片头部的 `.settings-provider` 单选组，头部只留标题和问号说明。`chooseExecutable(tool: CliProvider)`。其余逻辑不动：连接测试的身份绑定、失败字段跳转、`tabForField`、`renderFormCardFooter("ai")`。
- `settings.css`：
  ```css
  .ai-split { display: grid; grid-template-columns: 216px minmax(0, 1fr); gap: 20px; align-items: start; margin-top: 18px; }
  .ai-tool-list { position: sticky; top: 0; display: grid; gap: 2px; align-content: start; min-width: 0; }
  .ai-tool { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 34px; padding: 0 10px 0 6px;
    border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--ink); font-size: 13px; font-weight: 500;
    text-align: start; transition: background-color 120ms ease; }
  .ai-tool:hover:not(.is-active):not(:disabled) { background: var(--hover); }
  .ai-tool.is-active { background: var(--active); font-weight: 600; }
  .ai-tool:disabled { opacity: 0.5; cursor: default; }
  .ai-tool-icon { display: grid; place-items: center; width: 22px; height: 22px; flex: 0 0 22px; border-radius: 6px;
    background: var(--tool-tint); color: #ffffff; font-size: 10px; font-weight: 700; letter-spacing: 0.02em; }
  .ai-tool-icon[data-tool="codex"] { --tool-tint: #8e8e93; }
  .ai-tool-icon[data-tool="claude"] { --tool-tint: #c8743c; }
  .ai-tool-icon[data-tool="api"] { --tool-tint: #6d55b8; }
  .ai-tool-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ai-tool-dot { width: 7px; height: 7px; flex: 0 0 7px; margin-inline-start: auto; border-radius: var(--radius-pill); visibility: hidden; }
  .ai-tool.is-found .ai-tool-dot { visibility: visible; background: var(--settings-success); }
  .ai-tool-detail { display: grid; gap: 14px; min-width: 0; }
  .ai-tool-detail > .settings-card-footer { margin-top: 4px; }
  ```
  最后两条是原来 `.settings-card-body` 给字段提供的间距；字段搬进了 `.ai-tool-detail`，要跟着搬过来。
- `settings.css` 的 916px 断点里加：
  ```css
  .ai-split { grid-template-columns: minmax(0, 1fr); gap: 14px; }
  .ai-tool-list { position: static; grid-template-columns: repeat(auto-fill, minmax(136px, 1fr)); }
  ```
- `prefers-reduced-motion` 那条规则的选择器列表里把 `.settings-provider label` 换成 `.ai-tool`。
- 图标块的两个字母：取名称第一个单词的前两个字符，`Codex` 是 `Co`、`Claude Code` 是 `Cl`、`自定义 API` 是 `自定`。底色是实现者的取舍，上面给了起始值。

- [ ] **Step 4: 运行，确认通过**

Run: `cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 构建成功；全部 PASS，包括 `moduleResolution`、`stageCRegressions` 里读取 `Settings.tsx` 源码的断言。

---

### Task 10: 状态点、逐工具检测、窄窗口、文案

**Files:**
- Modify: `desktop/src/settingsState.ts`（文件末尾）
- Modify: `desktop/src/Settings.tsx:90-95`、`250-275`、`604-606`、`690-696`
- Modify: `desktop/src/languageEnglish.ts`
- Modify: `desktop/tests/browser/settings-split-native.ts`（`FixtureState`、`check_tool`）
- Modify: `desktop/tests/browser/settings-split-check.mjs`（新增检查）
- Test: `desktop/tests/settingsState.test.mjs`、`desktop/tests/settingsLayout.test.mjs`

**Interfaces:**
- Produces（`./settingsState`）：
  ```ts
  export type ToolCheck = { key: string; status?: ToolStatus; failed?: boolean }
  export type ToolChecks = Partial<Record<CliProvider, ToolCheck>>
  export function visibleToolCheck(checks: ToolChecks, id: CliProvider, path: string): ToolStatus | undefined
  export function apiConfigComplete(api: Preferences["api"], token: string): boolean
  ```
  `visibleToolCheck`：只有 `checks[id]?.key === path` 且有 `status` 时返回它，否则 `undefined`。`apiConfigComplete`：地址、模型非空，且密钥非空或地址是回环地址；实现用 `isLoopbackBaseUrl`，不抛异常。
- Produces（`settings-split-native.ts` 的夹具）：`foundTools: string[]`，默认 `["codex", "claude"]`。`check_tool` 按 `args.provider` 回答：在 `foundTools` 里返回 `{ executable: "/fixture/<provider>", keyAvailable: true }`，否则 `{ executable: null, keyAvailable: false }`。
- 问号说明的新文案，中文原样写成：
  `本机工具（Codex、Claude Code 等）使用本机已安装并登录的程序，留空程序路径会自动查找。自定义 API 使用 OpenAI 兼容接口：地址填 API 根地址，模型填服务商提供的模型 ID，本机 localhost/127.0.0.1 服务可留空密钥。绿点只表示找到程序或配置齐全，不代表已登录。密钥保存在本机私有文件中。`

- [ ] **Step 1: 写失败的测试**

`desktop/tests/settingsState.test.mjs`（import 里补 `apiConfigComplete, visibleToolCheck, type ToolChecks`）：

```js
test("a late tool check never covers a newer path, and the API dot needs a complete configuration", () => {
  const checks = { codex: { key: "/old/codex", status: { executable: "/old/codex", keyAvailable: true } } }
  assert.deepEqual(visibleToolCheck(checks, "codex", "/old/codex"), { executable: "/old/codex", keyAvailable: true })
  assert.equal(visibleToolCheck(checks, "codex", "/new/codex"), undefined)
  assert.equal(visibleToolCheck(checks, "claude", ""), undefined)
  assert.equal(visibleToolCheck({ codex: { key: "", failed: true } }, "codex", ""), undefined)

  const api = { baseUrl: "https://api.example.com/v1", model: "m" }
  assert.equal(apiConfigComplete(api, "secret"), true)
  assert.equal(apiConfigComplete(api, ""), false)
  assert.equal(apiConfigComplete({ baseUrl: "http://localhost:1234/v1", model: "m" }, ""), true)
  assert.equal(apiConfigComplete({ baseUrl: "https://api.example.com/v1", model: "" }, "secret"), false)
})
```

`desktop/tests/settingsLayout.test.mjs`：

```js
test("the tool list turns into wrapping labels in narrow windows and new copy exists in English", () => {
  const css = readFileSync(new URL("../src/settings.css", import.meta.url), "utf8")
  const narrow = css.slice(css.indexOf("@media (max-width: 916px)"))
  assert.match(narrow.slice(0, narrow.indexOf("@media (max-width: 776px)")),
    /\.ai-tool-list\s*\{[^}]*position:\s*static[^}]*repeat\(auto-fill, minmax\(136px, 1fr\)\)/)
  const english = readFileSync(new URL("../src/languageEnglish.ts", import.meta.url), "utf8")
  for (const key of [
    "本机工具（Codex、Claude Code 等）使用本机已安装并登录的程序，留空程序路径会自动查找。自定义 API 使用 OpenAI 兼容接口：地址填 API 根地址，模型填服务商提供的模型 ID，本机 localhost/127.0.0.1 服务可留空密钥。绿点只表示找到程序或配置齐全，不代表已登录。密钥保存在本机私有文件中。",
  ]) assert.ok(english.includes(JSON.stringify(key) + ":"), key)
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `cd desktop && node --test tests/settingsState.test.mjs tests/settingsLayout.test.mjs`
Expected: 新增两条 FAIL。

- [ ] **Step 3: 实现**

- `Settings.tsx`：`toolInfo`、`toolError` 两个 state 换成一个 `toolChecks: ToolChecks` state。一个 effect 依赖 `JSON.stringify(cliTools.map(tool => paths[tool.id] ?? ""))`，每次给每个 CLI 工具排一个 200 毫秒的定时器去 `checkTool(tool.id, path)`，回调里在 `mounted.current` 为真时写入 `{ key: path, status }` 或 `{ key: path, failed: true }`；清理函数清掉全部定时器。渲染时 `toolInfo = visibleToolCheck(toolChecks, provider, paths[provider] ?? "")`，`toolError` 是该项 `failed` 时的现有文案。原来依赖 `toolInfo, toolError` 的跳转逻辑不改。
- 状态点：CLI 工具看 `visibleToolCheck(...)` 的 `executable`；`api` 看 `apiConfigComplete(api, draft.apiToken)`；还没有结果时不加 `is-found`。没找到的行名称用次要文字颜色：`.ai-tool:not(.is-found):not(.is-active) .ai-tool-label { color: var(--muted); }`。
- 问号说明换成上面的新文案，`languageEnglish.ts` 补英文：
  `Local tools (Codex, Claude Code and others) use programs installed and signed in on this Mac; leave the path empty to search automatically. Custom API uses an OpenAI-compatible endpoint: enter the API root URL and the model ID from your provider; local localhost/127.0.0.1 services need no key. A green dot only means the program was found or the configuration is complete, not that you are signed in. Keys are stored in a private file on this Mac.`
- `settings-split-native.ts`：加 `foundTools`，改 `check_tool`。
- `settings-split-check.mjs`：加四项检查，写法照文件里已有的 `check(name, run)`：
  1. `AI 工具列表的状态点`：默认夹具下 `#ai-tool-codex`、`#ai-tool-claude` 有 `is-found`，`#ai-tool-api` 没有；`foundTools: ["codex"]` 时 `#ai-tool-claude` 没有，且它的 `.ai-tool-label` 计算色等于 `--muted` 的实际颜色。
  2. `工具列表不随内容滚动`：把 `form.settings-form` 滚到底，`.ai-tool-list` 的 `getBoundingClientRect().top` 前后相差小于 1px。
  3. `720×580 下没有横向滚动`：`form.settings-form` 的 `scrollWidth <= clientWidth`，`.ai-tool-list` 的计算 `position` 是 `static`；英文界面（`language: "en"`）下同样成立。
  4. `换一个工具保存后生效`：点 `#ai-tool-claude`，断言 `#claude-path` 存在、`#codex-path` 不存在；点保存，夹具记录的 `save_preferences` 调用里 `preferences.provider === "claude"`。
  5. `再点一次已选中的行不清空结果`：选「自定义 API」，填好地址和模型后点「测试连接」（夹具会返回一个错误），确认错误提示出现；再点一次 `#ai-tool-api`，断言错误提示还在。

- [ ] **Step 4: 运行，确认通过**

Run: `cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 构建成功；全部 PASS。

Run（真实页面，脚本在 `desktop/tests/browser/`）：
`LINKREAD_PLAYWRIGHT=<本机 Playwright 所在目录> LINKREAD_ENGINE=chrome node settings-split-build.mjs && node settings-split-check.mjs --shots`
Expected: 原有的检查和新增四项全部 `PASS`；截图在 `settings-split-verification/shots/`，720×580、1060×640、1440×900 乘以浅色、深色都要看一遍：列表不被裁切，问号说明、密钥菜单、模型列表靠边时不被裁掉。
Playwright 不在仓库里，位置见会话记忆；找不到就如实说明这一步没跑。

---

### Task 11: 文档与全量验证

**Files:**
- Modify: `desktop/README.md`（第 14-15 行、第 54-64 行、第 80 行）
- Modify: `docs/ai-enrichment.md`（第 21-25 行，Provider 一节）

- [ ] **Step 1: 更新文档**

- `desktop/README.md` 设置页那一段（第 62 行）后面补一段：「AI 生成」里是左右分栏：左边是工具列表，顺序固定为清单的顺序，绿点表示本机找到了该程序（自定义 API 表示地址、模型和密钥已填），不代表已登录；点一行即选为默认工具，点「保存设置」后生效；右侧只显示选中工具的设置；视口宽 916px 以下时列表变成详情上方的一排标签。工具清单只有一份：`src/linkread_desktop/ai/tools.json`，前端、Rust、Python 都读它。
- `desktop/README.md:80` 的「已找到 Codex / Claude CLI 的绿点只代表找到了可执行文件」改成「工具列表里的绿点只代表找到了可执行文件，不代表登录认证已通过」。
- `docs/ai-enrichment.md` Provider 一节开头补三句：工具清单在 `src/linkread_desktop/ai/tools.json`；三端怎么读它；清单的校验规则共用 `tests/fixtures/ai_tools_registry.json`。

- [ ] **Step 2: 全量验证**

Run: `.venv/bin/python -m pytest -q`
Expected: 全部 PASS。

Run: `npm ci --prefix desktop && cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 构建成功，全部 PASS。

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml`
Expected: 全部 PASS。

Run: `git status --short`
Expected: 只有本计划列出的文件，加上新建的 `tools.json`、`tools.py`、`tools.rs`、`aiTools.ts`、两个新测试文件和共用用例。没有提交。

- [ ] **Step 3: 交给用户确认 WKWebView 里的效果**

`sh desktop/dev.sh` 打开设置 → AI 生成，请用户看一眼：三行工具、绿点、点选后右侧切换、窄窗口下的标签排布。
