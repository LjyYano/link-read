# 通用 CLI 适配器与 Antigravity、GitHub Copilot、OpenCode 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 加一个通用的 CLI 适配器，把 Antigravity、GitHub Copilot、OpenCode 三个本机工具接进清单。接进来之后，用户在设置里选中它、保存，就能完整生成一篇文章，而且生成过程中它执行不了任何工具调用。

**Architecture:** `src/linkread_desktop/ai/agent_cli.py` 里是一个通用适配器 `AgentCliProvider`，加上每个工具的一段规格 `CliSpec`。规格只描述「怎么拼命令、提示词怎么送、怎么解析输出、要不要清理会话」，公共的部分（临时目录、干净的环境、进程组、超时、错误不回显）都在适配器里。`provider.py` 的 `make_provider` 在 Codex、Claude Code、自定义 API 之后按清单分发到它。三个工具进 `tools.json`，Rust 和前端跟着清单变。

**Tech Stack:** Python 3.11+（`subprocess`、`threading`、`importlib`）、pytest；前端只动 `aiTools.ts` 的 `providers` 常量、一条说明文案和测试。

**Spec:** `docs/superpowers/specs/2026-11-30-ai-tools-design.md`

这是三份计划里的第二份，接在 `2026-11-30-ai-tools-registry.md` 之后。第三份按文档加其余六个工具。

## Global Constraints

- 准入检查单八条（规格第 5 节）：无交互；所有工具调用被禁用或拒绝；提示词走 stdin 或临时文件，不进命令行参数；输出可解析；超时后进程组和子进程都被结束；子进程环境没有 LinkRead 的密钥，也不加载用户项目里的配置、插件、MCP、技能；会话能关就关、能删就删，都不行的在设置页写明；版本不认识时给可读的错误，不回显原始输出。
- 错误信息、日志、异常文本里不出现 stdout、stderr 的原文，也不出现字幕。
- `CodexProvider`、`ClaudeProvider`、`OpenAICompatibleProvider` 不改，它们的现有测试不改。
- 清单顺序：`codex`、`claude`、`api`、`copilot`、`antigravity`、`opencode`。`id` 一经写入不再改。
- 档位：`copilot` 是 `minimal, low, medium, high, xhigh, max`；`antigravity` 是 `low, medium, high, xhigh, max`；`opencode` 没有档位（空数组）。
- 可执行文件：`copilot`、`agy`、`opencode`。`opencode` 的 `searchDirs` 是 `[".opencode/bin"]`，另两个是空数组（`agy` 所在的 `.local/bin` 已在全局查找路径里）。
- 清单里每个 `cli` 工具，除 `codex`、`claude` 外，都必须有一段适配器规格；每段规格的工具也必须在清单里。测试盯着这一条。
- 会话：Antigravity 没有关闭或删除的办法，设置页写明；Copilot 用 `--sync-session=off` 并在跑完后删除本次会话目录；OpenCode 跑完后 `session delete`。清理是尽力而为，失败不影响结果，也不能删错东西。
- 真机调用只发生在 Task 5，对象是本机已登录的 Antigravity 和 Copilot。用户已在 2026-11-30 同意。OpenCode 在用户登录服务商之前不做真机调用。
- 在主工作区直接改。本计划没有提交步骤：改动保持未提交，等用户要求时再提交（提交信息带 `[skip ci]`）。不触发 GitHub Actions。
- 验证命令（仓库根目录）：`.venv/bin/python -m pytest -q`；`npm ci --prefix desktop && cd desktop && npm run build && node --test tests/*.test.mjs`；`cargo test --manifest-path desktop/src-tauri/Cargo.toml`。

## Review Focus

规格隐含、但没有现成测试覆盖、最可能影响使用者的五种情况。每一条都钉在 owning task 的测试里。

1. **工具明明被禁用了，某次运行里却真有一步执行成功**（新版本放开了限制）→ 适配器丢弃这次结果并报错，绝不把执行过工具的输出当成分析结果。（Task 1，三种输出形态各一条）
2. **模型调用失败后 CLI 不退出**（OpenCode 1.18 实测如此）→ 看到失败信号就结束进程组并报错，不等 300 秒超时。（Task 4）
3. **清理会话时拿到的编号不对**（输出被污染，或指向用户已有的会话）→ 编号格式不对、或会话目录不是这次运行新建的，就不删。（Task 3、Task 4）
4. **用户自己的配置把限制放开了**（环境里有 `COPILOT_ALLOW_ALL`，或 OpenCode 的配置合并后又有权限）→ 这些变量被子进程环境剔除；OpenCode 的拒绝规则通过 `OPENCODE_CONFIG_CONTENT` 下发，用户自己的同名变量被替换掉。（Task 3、Task 4）
5. **用户只配了环境变量密钥，从 Finder 启动的 App 读不到** → 报「未登录或登录已过期」，提示在终端登录，不回显原始报错。（Task 2 到 Task 4 的关键词表测试）

---

### Task 1: 通用适配器骨架

**Files:**
- Create: `src/linkread_desktop/ai/agent_cli.py`
- Create: `tests/test_agent_cli.py`
- Modify: `src/linkread_desktop/ai/provider.py`（`openai_compatible.py` 里拼系统提示的那段搬来这里；`make_provider` 末尾）
- Modify: `src/linkread_desktop/ai/openai_compatible.py:206-221`（改调搬过来的函数，文字不变）

**Interfaces:**
- Produces（`linkread_desktop.ai.provider`）：`schema_system_prompt(prompt: str, schema: dict) -> str`，就是 `openai_compatible.generate` 里现在按提示词里汉字数选中英文的那两段，逐字不变。
- Produces（`linkread_desktop.ai.agent_cli`）：
  ```python
  @dataclass
  class CliCall:
      work: Path              # 本次运行的私有临时目录，也是子进程的工作目录
      executable: str
      prompt: str             # 已经加上 schema 说明的完整提示词
      schema: dict
      schema_file: Path       # work / "schema.json"
      model: str | None
      effort: str | None
      timeout_seconds: int
      stdout: str = ""
      stderr_tail: str = ""   # 最后一千字符，只用来匹配关键词，永远不进错误信息
      started_at: float = 0.0
      session_id: str = ""   # 规格的解析函数从输出里取到的会话编号，只给 cleanup 用
      child_env: dict[str, str] = field(default_factory=dict)   # 实际传给子进程的环境

  @dataclass(frozen=True)
  class CliSpec:
      tool_id: str
      build: Callable[[CliCall], list[str]]            # 可执行文件之后的参数，不含提示词
      parse: Callable[[CliCall], dict]                 # 解析 stdout，失败抛 ProviderError
      stdin: Callable[[CliCall], str] = lambda call: call.prompt
      env: Callable[[CliCall], dict[str, str]] = lambda call: {}
      env_remove: tuple[str, ...] = ()
      env_fallbacks: Callable[[CliCall], list[dict[str, str]]] | None = None   # 依次尝试的内联配置
      config_error: str = ""                            # stderr 里出现这段文字就换下一种配置重试
      abort_on: tuple[str, ...] = ()                    # stderr 里出现任一关键词就立刻结束进程组
      failures: tuple[tuple[tuple[str, ...], str, str], ...] = ()   # (关键词, 固定文案, 错误码)
      cleanup: Callable[[CliCall], None] | None = None

  class AgentCliProvider:
      name: str
      model: str | None
      executable: str
      reasoning_effort: str | None
      supports_reasoning_effort = False
      supports_cancel = False
      def __init__(self, spec: CliSpec, *, model: str | None = None, executable: str | None = None,
                   reasoning_effort: str | None = None): ...
      def generate(self, prompt: str, schema: dict, *, timeout_seconds: int) -> dict: ...

  def json_from_text(text: str, name: str) -> dict      # 去掉代码围栏后 json.loads；不是对象就抛 model_output_invalid
  def provider_for(tool_id: str, **kwargs) -> AgentCliProvider | None
  SPECS: dict[str, CliSpec]
  ```
- `make_provider` 在三个分支之后加：`adapter = agent_cli.provider_for(name, model=model, executable=executable, reasoning_effort=reasoning_effort)`，非空就返回；`agent_cli` 在函数体内导入，避免循环引用。
- `AgentCliProvider.__init__`：模型和档位用 `provider.py` 现有的 `_validated_cli_model`、`_validated_effort`。档位的允许值取清单里该工具的 `efforts`；工具没有档位却传了档位，抛 `ProviderError(code="configuration_invalid", action="settings")`。`executable` 为空时用清单里该工具的第一个可执行文件名。
- `generate` 按规格第 4 节的九步做。`CliCall` 用 `dataclasses.field(default_factory=dict)` 给 `child_env` 默认值。要点：
  - 找不到可执行文件：`ProviderError(f"没有找到{label}。请安装 {label} 并完成登录", code="dependency_missing", retryable=False, action="setup")`。
  - 环境：`provider._subprocess_env(keep_anthropic=False)`，去掉 `env_remove`，再加上 `env`。有 `env_fallbacks` 时先用第一种；退出码非零且 `stderr_tail` 小写后含 `config_error`，就换下一种重跑，每种最多跑一次。
  - 可执行文件用 `shutil.which(self.executable)` 解析成绝对路径，命令是 `[解析结果, *spec.build(call)]`。
  - 子进程：`subprocess.Popen(..., cwd=work, env=env, start_new_session=True, text=True, encoding="utf-8", errors="replace")`。实际用到的 `env` 存进 `call.child_env`。两个守护线程分别读 stdout 和 `stderr_tail`。主线程每 0.2 秒看一次：`abort_on` 命中，或超过 `timeout_seconds`，就 `os.killpg(pid, SIGKILL)` 再 `wait()`；前者抛 `failures` 匹配到的错误，匹配不到抛通用的 `model_failed`，后者抛 `model_timeout`。
  - 退出码非零：先用 `failures` 匹配 `stderr_tail`，都不中就用现有的 `_failure(label, process)` 等价的文案（退出码可以带，原文不带）。
  - 解析出来的不是字典，抛 `model_output_invalid`。
  - 清理：`cleanup` 抛任何异常都吞掉；清理里再起子进程时带 10 秒超时和进程组结束。
- 测试用的假 CLI：一个 Python 脚本，把参数、工作目录、stdin 和环境里带前缀的变量写进 `FAKE_RECORD_DIR`，然后按 `FAKE_MODE` 行事。`FAKE_OUTPUT` 是一个文件路径，`ok` 模式把它的内容写到 stdout。

- [ ] **Step 1: 写失败的测试 `tests/test_agent_cli.py`**

```python
import json
import os
import stat
import subprocess
import sys
import textwrap
import time
from pathlib import Path

import pytest

from linkread_desktop.ai import agent_cli, provider
from linkread_desktop.ai.provider import ProviderError, make_provider, schema_system_prompt

FAKE_CLI = textwrap.dedent('''
    import json, os, pathlib, subprocess, sys, time
    root = pathlib.Path(os.environ["FAKE_RECORD_DIR"])
    root.joinpath("argv.json").write_text(json.dumps(sys.argv[1:]))
    root.joinpath("cwd.txt").write_text(os.getcwd())
    root.joinpath("stdin.txt").write_text(sys.stdin.read())
    names = ("LINKREAD_", "ANTHROPIC_", "COPILOT_", "OPENCODE_", "LEAK_")
    root.joinpath("env.json").write_text(json.dumps({k: v for k, v in os.environ.items() if k.startswith(names)}))
    with root.joinpath("configs.jsonl").open("a") as sink:
        sink.write(os.environ.get("OPENCODE_CONFIG_CONTENT", "") + "\n")
    mode = os.environ.get("FAKE_MODE", "ok")
    if mode == "ok":
        sys.stdout.write(pathlib.Path(os.environ["FAKE_OUTPUT"]).read_text())
    elif mode == "reject_legacy_config":
        if '"agent"' in os.environ["OPENCODE_CONFIG_CONTENT"]:
            sys.stderr.write("Error: Configuration is invalid at OPENCODE_CONFIG_CONTENT"); sys.exit(1)
        sys.stdout.write(pathlib.Path(os.environ["FAKE_OUTPUT"]).read_text())
    elif mode == "hang":
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
        while True:
            root.joinpath("child.pid").write_text(str(child.pid))
            time.sleep(0.05)
    elif mode == "abort":
        sys.stderr.write(os.environ["FAKE_STDERR"]); sys.stderr.flush()
        time.sleep(120)
    elif mode == "exit":
        sys.stderr.write(os.environ.get("FAKE_STDERR", "")); sys.stderr.flush()
        sys.exit(int(os.environ.get("FAKE_EXIT", "2")))
''')

SECRET_PROMPT = "SUMMARY-OF-TRANSCRIPT-下文是字幕材料"


@pytest.fixture(autouse=True)
def registry_entry_for_the_test_tool(monkeypatch):
    """`tool-x` 只存在于测试里；适配器按清单取名称和档位，所以给它一条。"""
    from types import SimpleNamespace
    real_tool = agent_cli.tools.tool
    known = set(agent_cli.tools.tool_ids())
    monkeypatch.setattr(agent_cli.tools, "tool",
                        lambda tool_id: real_tool(tool_id) if tool_id in known else SimpleNamespace(name="Tool X", efforts=("low", "high"), executables=("toolx",)))


def install_fake(tmp_path, name="toolx", mode="ok", output="", stderr="", **env):
    record = tmp_path / "record"
    record.mkdir(exist_ok=True)
    out = tmp_path / "output.json"
    out.write_text(output, encoding="utf-8")
    path = tmp_path / name
    path.write_text("#!" + sys.executable + "\n" + FAKE_CLI, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return path, {"FAKE_RECORD_DIR": str(record), "FAKE_MODE": mode, "FAKE_OUTPUT": str(out),
                  "FAKE_STDERR": stderr, **env}


def plain_json(call):
    return agent_cli.json_from_text(call.stdout, "Tool X")


SPEC = agent_cli.CliSpec(tool_id="tool-x", build=lambda call: ["run", "--json-schema", str(call.schema_file)], parse=plain_json)


def recorded(tmp_path):
    record = tmp_path / "record"
    return (json.loads((record / "argv.json").read_text()), (record / "stdin.txt").read_text(),
            (record / "cwd.txt").read_text(), json.loads((record / "env.json").read_text()))


def test_prompt_goes_in_on_stdin_with_the_schema_and_never_into_argv(tmp_path, monkeypatch):
    path, env = install_fake(tmp_path, output='{"summary": "ok"}')
    monkeypatch.setenv("LINKREAD_API_TOKEN", "chat-secret")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "claude-secret")
    monkeypatch.setenv("LEAK_TOKEN", "leak-secret")
    for key in ("FAKE_RECORD_DIR", "FAKE_MODE", "FAKE_OUTPUT"):
        monkeypatch.setenv(key, env[key])
    result = agent_cli.AgentCliProvider(SPEC, executable=str(path)).generate(SECRET_PROMPT, {"type": "object"}, timeout_seconds=30)
    assert result == {"summary": "ok"}
    argv, stdin, cwd, seen_env = recorded(tmp_path)
    assert argv[0] == "run" and argv[-1].endswith("schema.json")
    assert all(SECRET_PROMPT not in arg and "字幕材料" not in arg for arg in argv)
    assert stdin == schema_system_prompt(SECRET_PROMPT, {"type": "object"}) + "\n\n" + SECRET_PROMPT
    assert Path(cwd) != tmp_path and Path(cwd).name.startswith("linkread-tool-x-")
    assert not Path(cwd).exists()
    assert not {"LINKREAD_API_TOKEN", "ANTHROPIC_API_KEY", "LEAK_TOKEN"} & set(seen_env)


def test_output_that_is_not_a_json_object_is_invalid_and_errors_never_echo_output(tmp_path, monkeypatch):
    for output in ("not json at all", "[1, 2]", "```python\nprint('hi')\n```", 'PREFIX {"summary": "ok"}'):
        path, env = install_fake(tmp_path, output=output)
        for key in ("FAKE_RECORD_DIR", "FAKE_MODE", "FAKE_OUTPUT"):
            monkeypatch.setenv(key, env[key])
        with pytest.raises(ProviderError) as caught:
            agent_cli.AgentCliProvider(SPEC, executable=str(path)).generate("p", {"type": "object"}, timeout_seconds=30)
        assert caught.value.code == "model_output_invalid"
        assert "print" not in str(caught.value) and "PREFIX" not in str(caught.value)


def test_a_nonzero_exit_maps_known_failures_to_fixed_text_and_hides_the_rest(tmp_path, monkeypatch):
    spec = agent_cli.CliSpec(tool_id="tool-x", build=lambda call: ["run"], parse=plain_json,
                             failures=((("not logged in", "401"), "请先完成登录", "authentication_missing"),
                                       (("usage limit",), "额度已用完", "rate_or_quota_limited")))
    for stderr, code, message in [("Error: Not logged in, token expired SECRET-STDERR", "authentication_missing", "请先完成登录"),
                                  ("usage limit reached", "rate_or_quota_limited", "额度已用完"),
                                  ("something else went wrong SECRET-STDERR", "provider_exit", "Tool X")]:
        path, env = install_fake(tmp_path, mode="exit", stderr=stderr)
        for key in ("FAKE_RECORD_DIR", "FAKE_MODE", "FAKE_STDERR"):
            monkeypatch.setenv(key, env[key])
        with pytest.raises(ProviderError) as caught:
            agent_cli.AgentCliProvider(spec, executable=str(path)).generate("p", {"type": "object"}, timeout_seconds=30)
        assert caught.value.code == code
        assert message in str(caught.value)
        assert "SECRET-STDERR" not in str(caught.value)


def test_timeout_kills_the_whole_process_group(tmp_path, monkeypatch):
    path, env = install_fake(tmp_path, mode="hang")
    for key in ("FAKE_RECORD_DIR", "FAKE_MODE"):
        monkeypatch.setenv(key, env[key])
    started = time.monotonic()
    with pytest.raises(ProviderError) as caught:
        agent_cli.AgentCliProvider(SPEC, executable=str(path)).generate("p", {"type": "object"}, timeout_seconds=1)
    assert caught.value.code == "model_timeout"
    assert time.monotonic() - started < 10
    child_pid = int((tmp_path / "record" / "child.pid").read_text())
    time.sleep(0.3)
    with pytest.raises(ProcessLookupError):
        os.kill(child_pid, 0)


def test_missing_executable_is_a_setup_error_and_make_provider_dispatches_by_spec(monkeypatch):
    monkeypatch.setattr(provider.shutil, "which", lambda name: None)
    with pytest.raises(ProviderError) as caught:
        agent_cli.AgentCliProvider(SPEC)
    assert (caught.value.code, caught.value.action) == ("dependency_missing", "setup")
    monkeypatch.setitem(agent_cli.SPECS, "tool-x", SPEC)
    try:
        assert isinstance(make_provider("tool-x"), agent_cli.AgentCliProvider)
        with pytest.raises(ProviderError):
            make_provider("no-such-tool")
    finally:
        agent_cli.SPECS.pop("tool-x", None)


def test_an_effort_outside_the_tools_vocabulary_is_a_settings_error():
    with pytest.raises(ProviderError) as caught:
        agent_cli.AgentCliProvider(SPEC, reasoning_effort="ultra")
    assert (caught.value.code, caught.value.action) == ("configuration_invalid", "settings")
    assert agent_cli.AgentCliProvider(SPEC, reasoning_effort="high").reasoning_effort == "high"
```

- [ ] **Step 2: 运行，确认失败**

Run: `.venv/bin/python -m pytest -q tests/test_agent_cli.py`
Expected: 全部 ERROR，`ModuleNotFoundError: linkread_desktop.ai.agent_cli`。

- [ ] **Step 3: 实现**

`agent_cli.py` 里清单的读取写成 `from . import tools`，名称和档位都取自 `tools.tool(spec.tool_id)`。写成模块属性访问，测试才能替换它。`AgentCliProvider.generate` 里把提示词定成 `schema_system_prompt(prompt, schema) + "\n\n" + prompt`。

- [ ] **Step 4: 运行，确认通过**

Run: `.venv/bin/python -m pytest -q`
Expected: 全部 PASS。`test_openai_compatible.py` 里断言请求体含 schema 文字的测试照常通过。

---

### Task 2: Antigravity

依据是规格第 6 节在 1.5.18 上量到的事实。

**Files:**
- Modify: `src/linkread_desktop/ai/agent_cli.py`（加 `ANTIGRAVITY` 规格并登记进 `SPECS`）
- Modify: `src/linkread_desktop/ai/tools.json`（`api` 之后加一项）
- Modify: `desktop/src/aiTools.ts`（`providers`、`toolNotes`）
- Modify: `desktop/src/Settings.tsx`（CLI 工具的状态行下加说明）
- Modify: `desktop/src/languageEnglish.ts`
- Modify: `desktop/src/settings.css`（图标块底色）
- Test: `tests/test_agent_cli.py`、`tests/test_ai_tools.py`、`desktop/tests/aiTools.test.mjs`、`desktop/tests/settingsLayout.test.mjs`、`desktop/src-tauri/src/tools.rs` 的测试

**Interfaces:**
- Consumes: Task 1 的 `CliSpec`、`CliCall`、`json_from_text`。
- Produces（`agent_cli`）：
  ```python
  ANTIGRAVITY = CliSpec(
      tool_id="antigravity",
      build=lambda call: ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
                          "--print-timeout", f"{call.timeout_seconds}s",
                          "--settings", '{"agentMode":"","toolPermission":"strict"}',
                          *(["--model", call.model] if call.model else []),
                          *(["--effort", call.effort] if call.effort else []),
                          "--json-schema", str(call.schema_file)],
      stdin=lambda call: json.dumps({"event": "user", "message": {"content": call.prompt}}, ensure_ascii=False) + "\n",
      parse=_parse_antigravity,
  )
  ```
  `_parse_antigravity(call)` 逐行读 NDJSON：
  - 任何 `step_update` 的 `step_type` 是 `tool` 且 `state` 为 `DONE` → 抛 `ProviderError("Antigravity 执行了工具调用，这次结果已放弃")`，码 `model_output_invalid`。`state` 为 `ERROR` 的工具步骤是被拒绝，正常。
  - 没有 `result` 事件 → `model_output_invalid`。
  - `result.status` 不是 `SUCCESS` → 用 `failures` 匹配后抛错，匹配不到抛通用的 `model_failed`。`failures` 先只放两条：`(("login", "not authenticated", "unauthorized"), "Antigravity 未登录或登录已过期，请在终端运行 agy 完成登录", "authentication_missing")` 和 `(("unknown flag", "unrecognized", "invalid value for setting"), "Antigravity CLI 版本与 LinkRead 不兼容，请运行 agy update", "configuration_invalid")`。
  - `structured_output` 是字典就返回它；否则 `response` 非空就 `json_from_text`；再否则 `model_output_invalid`。
- Produces（`aiTools.ts`）：`providers` 加 `"antigravity"`；`export const toolNotes: Readonly<Partial<Record<Provider, string>>>`，`antigravity` 一项的值是中文原文 `Antigravity 会把每次对话留在它的历史记录里，LinkRead 无法关闭或删除。`（渲染时再过 `tr`，所以不能在模块加载时调 `tr`）。
- Produces（`Settings.tsx`）：`codex`、`claude` 之外的 CLI 工具，状态行后面多两段：`tr("将使用本机 {0} 的登录状态。", providerNames[provider])`；`toolNotes[provider]` 存在时再显示 `tr(toolNotes[provider])`。两段的容器是 `<p id={`${provider}-note`}>`，样式沿用 `#claude-auth-status` 那条。
- 清单新增：`{ "id": "antigravity", "kind": "cli", "name": "Antigravity", "executables": ["agy"], "searchDirs": [], "efforts": ["low", "medium", "high", "xhigh", "max"] }`，放在 `api` 后面。

- [ ] **Step 1: 写失败的测试**

`tests/test_agent_cli.py` 追加：

```python
def ndjson(*events):
    return "".join(json.dumps(event, ensure_ascii=False) + "\n" for event in events)


def antigravity_events(**result_extra):
    return [
        {"event": "init", "conversation_id": "c1", "init": {"cwd": "/x", "tools": ["read_file", "run_command"], "permission_mode": "strict"}},
        {"event": "step_update", "step_update": {"conversation_id": "c1", "step_index": 1, "state": "DONE", "step_type": "agent_response"}},
        {"event": "result", "result": {"conversation_id": "c1", "status": "SUCCESS", "response": '{"summary": "ok"}\n',
                                       "structured_output": {"summary": "ok"}, **result_extra}},
    ]


def run_antigravity(tmp_path, monkeypatch, events, **provider_kwargs):
    path, env = install_fake(tmp_path, name="agy", output=ndjson(*events))
    for key in ("FAKE_RECORD_DIR", "FAKE_MODE", "FAKE_OUTPUT"):
        monkeypatch.setenv(key, env[key])
    return agent_cli.AgentCliProvider(agent_cli.SPECS["antigravity"], executable=str(path), **provider_kwargs)


def test_antigravity_is_locked_down_and_gets_its_prompt_as_one_stream_event(tmp_path, monkeypatch):
    provider_ = run_antigravity(tmp_path, monkeypatch, antigravity_events(), model="gemini-x", reasoning_effort="low")
    assert provider_.generate(SECRET_PROMPT, {"type": "object"}, timeout_seconds=120) == {"summary": "ok"}
    argv, stdin, _, _ = recorded(tmp_path)
    settings = json.loads(argv[argv.index("--settings") + 1])
    assert settings == {"agentMode": "", "toolPermission": "strict"}
    assert argv[argv.index("--print-timeout") + 1] == "120s"
    assert argv[argv.index("--model") + 1] == "gemini-x" and argv[argv.index("--effort") + 1] == "low"
    assert all(SECRET_PROMPT not in arg for arg in argv)
    assert json.loads(stdin) == {"event": "user", "message": {"content":
        schema_system_prompt(SECRET_PROMPT, {"type": "object"}) + "\n\n" + SECRET_PROMPT}}


@pytest.mark.parametrize("events, code", [
    (antigravity_events(response="", structured_output=None, denied_actions=[{"action": "read_file"}]), "model_output_invalid"),
    ([{"event": "step_update", "step_update": {"step_type": "tool", "tool_name": "run_command", "state": "DONE"}}], "model_output_invalid"),
    (antigravity_events(status="ERROR", error="invalid model selection SECRET-STDERR"), "model_failed"),
    ([{"event": "init", "init": {}}], "model_output_invalid"),
], ids=["tool-was-denied", "tool-actually-ran", "error-status", "no-result-event"])
def test_antigravity_refuses_empty_errorful_or_tool_using_runs(tmp_path, monkeypatch, events, code):
    with pytest.raises(ProviderError) as caught:
        run_antigravity(tmp_path, monkeypatch, events).generate("p", {"type": "object"}, timeout_seconds=120)
    assert caught.value.code == code
    assert "SECRET-STDERR" not in str(caught.value)
```

`tests/test_ai_tools.py` 的 `test_shipped_registry_lists_the_existing_tools_in_order` 改成断言 `("codex", "claude", "api", "antigravity")`，并追加：

```python
def test_every_registry_cli_tool_has_an_adapter_and_vice_versa():
    from linkread_desktop.ai import agent_cli
    cli = set(tools.cli_tool_ids()) - {"codex", "claude"}
    assert cli == set(agent_cli.SPECS)
```

`desktop/tests/aiTools.test.mjs` 的第一条改成 `["codex", "claude", "api", "antigravity"]`，并加 `assert.deepEqual(toolNotes.antigravity, "Antigravity 会把每次对话留在它的历史记录里，LinkRead 无法关闭或删除。")`。

`desktop/tests/settingsLayout.test.mjs`：列表顺序断言改成四项；新增一条，渲染 `provider: "antigravity"` 时断言 `id="antigravity-path"`、`id="antigravity-note"` 存在，文本含「将使用本机 Antigravity 的登录状态。」和「无法关闭或删除」。

`desktop/src-tauri/src/tools.rs` 的 `embedded_registry_is_valid_and_lists_the_existing_tools`：`ids` 改成四项，追加 `assert_eq!(REGISTRY.get("antigravity").unwrap().efforts, vec!["low", "medium", "high", "xhigh", "max"]);`。

- [ ] **Step 2: 运行，确认失败**

Run: `.venv/bin/python -m pytest -q tests/test_agent_cli.py tests/test_ai_tools.py && cd desktop && node --test tests/aiTools.test.mjs tests/settingsLayout.test.mjs`
Expected: FAIL，清单里没有 `antigravity`，`SPECS` 里也没有。

- [ ] **Step 3: 实现**

`_parse_antigravity` 按 Interfaces 写。`settings.css` 加 `.ai-tool-icon[data-tool="antigravity"] { --tool-tint: #1a73e8; }`（底色是实现者的取舍）。`languageEnglish.ts` 补三条：
- `将使用本机 {0} 的登录状态。` → `Uses the {0} sign-in on this Mac.`
- `Antigravity 会把每次对话留在它的历史记录里，LinkRead 无法关闭或删除。` → `Antigravity keeps every conversation in its history; LinkRead cannot turn this off or delete it.`

- [ ] **Step 4: 运行，确认通过**

Run: `.venv/bin/python -m pytest -q && cargo test --manifest-path desktop/src-tauri/Cargo.toml && cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 全部 PASS。设置页「AI 生成」的列表里出现第四行 Antigravity。

---

### Task 3: GitHub Copilot

依据是规格第 6 节在 1.0.117 上量到的事实。

**Files:**
- Modify: `src/linkread_desktop/ai/agent_cli.py`
- Modify: `src/linkread_desktop/ai/tools.json`（插在 `api` 和 `antigravity` 之间）
- Modify: `desktop/src/aiTools.ts`（`providers`）
- Modify: `desktop/src/settings.css`
- Test: `tests/test_agent_cli.py`、`tests/test_ai_tools.py`、`desktop/tests/aiTools.test.mjs`、`desktop/tests/settingsLayout.test.mjs`、`desktop/src-tauri/src/tools.rs` 的测试

**Interfaces:**
- Consumes: Task 1。
- Produces（`agent_cli`）：
  ```python
  COPILOT = CliSpec(
      tool_id="copilot",
      build=lambda call: ["--output-format", "json", "--stream", "off", "--no-auto-update", "--disallow-temp-dir",
                          "--available-tools", "linkread-no-tools",
                          "--deny-tool", "shell", "write", "read", "memory", "url",
                          "--disable-mcp-server", "github-mcp-server", "--sync-session=off",
                          *(["--model", call.model] if call.model else []),
                          *(["--reasoning-effort", call.effort] if call.effort else [])],
      env=lambda call: {"COPILOT_DISABLE_LOGIN_SHELL_ENV": "1", "COPILOT_AUTO_UPDATE": "false"},
      env_remove=("COPILOT_ALLOW_ALL", "COPILOT_ASSISTED_APPROVAL"),
      parse=_parse_copilot,
      cleanup=_delete_copilot_session,
  )
  ```
  `_parse_copilot(call)` 逐行读 NDJSON：
  - `type` 是 `tool.execution_complete` 且 `data.success` 为真 → 抛 `model_failed`，文案 `GitHub Copilot 执行了工具调用，这次结果已放弃`。
  - `type` 是 `session.start` → 把 `data.sessionId` 记进 `call.session_id`（`CliCall` 加一个 `session_id: str = ""` 字段）。
  - 取最后一条 `assistant.message` 里非空的 `data.content`，交给 `json_from_text`；一条都没有 → `model_output_invalid`。
  - `result` 事件的 `exitCode` 非零 → 用 `failures` 匹配后抛错。`failures`：`(("login", "not authenticated", "unauthorized", "401"), "GitHub Copilot 未登录或登录已过期，请在终端运行 copilot login", "authentication_missing")`、`(("usage limit", "quota", "rate limit"), "GitHub Copilot 额度已用完，请稍后再试", "rate_or_quota_limited")`、`(("unknown option", "unexpected argument", "invalid value"), "GitHub Copilot CLI 版本与 LinkRead 不兼容，请运行 copilot update", "configuration_invalid")`。
- 没有 `abort_on`：默认拒绝是预期行为，不是失败信号。
- Produces：`_delete_copilot_session(call)`：
  - `call.session_id` 不匹配 `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` 就返回。
  - 目录是 `<COPILOT_HOME 或 ~/.copilot>/session-state/<session_id>`。`COPILOT_HOME` 取这次子进程实际拿到的环境里的值。目录不存在就返回。
  - 目录的 `st_mtime` 早于 `call.started_at - 5` 就返回（不是这次运行新建的）。
  - 满足以上才 `shutil.rmtree(directory, ignore_errors=True)`。
- 清单新增：`{ "id": "copilot", "kind": "cli", "name": "GitHub Copilot", "executables": ["copilot"], "searchDirs": [], "efforts": ["minimal", "low", "medium", "high", "xhigh", "max"] }`，顺序变成 `codex`、`claude`、`api`、`copilot`、`antigravity`。

- [ ] **Step 1: 写失败的测试**

`tests/test_agent_cli.py` 追加：

```python
def copilot_events(*, content='{"summary": "ok"}', session="694f5c38-acb2-4dc2-a967-95cc5677500d", exit_code=0, tool=None):
    events = [{"type": "session.start", "data": {"sessionId": session, "context": {"cwd": "/x"}}},
              {"type": "assistant.message", "data": {"content": "", "toolRequests": []}}]
    if tool:
        events.append({"type": "tool.execution_complete", "data": {"toolName": tool, "success": True}})
    if content is not None:
        events.append({"type": "assistant.message", "data": {"content": content, "toolRequests": []}})
    events.append({"type": "result", "sessionId": session, "exitCode": exit_code, "usage": {"premiumRequests": 1}})
    return events


def run_copilot(tmp_path, monkeypatch, events, home, **provider_kwargs):
    path, env = install_fake(tmp_path, name="copilot", output=ndjson(*events))
    for key in ("FAKE_RECORD_DIR", "FAKE_MODE", "FAKE_OUTPUT"):
        monkeypatch.setenv(key, env[key])
    monkeypatch.setenv("COPILOT_ALLOW_ALL", "true")
    monkeypatch.setenv("COPILOT_HOME", str(home))
    return agent_cli.AgentCliProvider(agent_cli.SPECS["copilot"], executable=str(path), **provider_kwargs)


def test_copilot_sees_no_tools_and_its_env_cannot_widen_permissions(tmp_path, monkeypatch):
    home = tmp_path / "home"
    provider_ = run_copilot(tmp_path, monkeypatch, copilot_events(), home, model="gpt-x", reasoning_effort="high")
    assert provider_.generate(SECRET_PROMPT, {"type": "object"}, timeout_seconds=60) == {"summary": "ok"}
    argv, stdin, _, env = recorded(tmp_path)
    assert argv[:2] == ["--output-format", "json"]
    assert argv[argv.index("--available-tools") + 1] == "linkread-no-tools"
    assert argv[argv.index("--deny-tool") + 1:argv.index("--deny-tool") + 6] == ["shell", "write", "read", "memory", "url"]
    assert "--sync-session=off" in argv and "--prompt" not in argv
    assert argv[argv.index("--model") + 1] == "gpt-x" and argv[argv.index("--reasoning-effort") + 1] == "high"
    assert stdin.endswith(SECRET_PROMPT) and all(SECRET_PROMPT not in arg for arg in argv)
    assert env == {"COPILOT_DISABLE_LOGIN_SHELL_ENV": "1", "COPILOT_AUTO_UPDATE": "false"}


@pytest.mark.parametrize("events, code", [
    (copilot_events(tool="bash"), "model_failed"),
    (copilot_events(content=None), "model_output_invalid"),
    (copilot_events(exit_code=1), "model_failed"),
], ids=["tool-actually-ran", "no-assistant-message", "nonzero-exit"])
def test_copilot_refuses_tool_using_or_empty_runs(tmp_path, monkeypatch, events, code):
    home = tmp_path / "home"
    with pytest.raises(ProviderError) as caught:
        run_copilot(tmp_path, monkeypatch, events, home).generate("p", {"type": "object"}, timeout_seconds=60)
    assert caught.value.code == code


def test_copilot_deletes_only_the_session_this_run_created(tmp_path, monkeypatch):
    home = tmp_path / "home"
    sessions = home / "session-state"
    mine = sessions / "694f5c38-acb2-4dc2-a967-95cc5677500d"
    old = sessions / "0aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    unrelated = home / "important"
    for folder in (mine, old, unrelated):
        folder.mkdir(parents=True)
        (folder / "events.jsonl").write_text("x")
    past = time.time() - 3600
    os.utime(old, (past, past))
    os.utime(unrelated, (past, past))
    run_copilot(tmp_path, monkeypatch, copilot_events(), home).generate("p", {"type": "object"}, timeout_seconds=60)
    assert not mine.exists() and old.exists() and unrelated.exists()

    # 编号被污染时不删任何东西
    mine.mkdir(parents=True)
    (mine / "events.jsonl").write_text("x")
    run_copilot(tmp_path, monkeypatch, copilot_events(session="../../important"), home).generate("p", {"type": "object"}, timeout_seconds=60)
    assert mine.exists() and unrelated.exists()

    # 同名目录是运行之前就有的，不是这次新建的，不删
    os.utime(mine, (past, past))
    run_copilot(tmp_path, monkeypatch, copilot_events(), home).generate("p", {"type": "object"}, timeout_seconds=60)
    assert mine.exists()
```

`test_shipped_registry_lists_the_existing_tools_in_order` 和 `aiTools.test.mjs` 的顺序改成 `("codex", "claude", "api", "copilot", "antigravity")`；`settingsLayout.test.mjs` 的列表断言改成五项；`tools.rs` 的测试追加 Copilot 的档位断言。

- [ ] **Step 2: 运行，确认失败**

Run: `.venv/bin/python -m pytest -q tests/test_agent_cli.py`
Expected: FAIL，`SPECS` 里没有 `copilot`。

- [ ] **Step 3: 实现**

`settings.css` 加 `.ai-tool-icon[data-tool="copilot"] { --tool-tint: #24292f; }`。

- [ ] **Step 4: 运行，确认通过**

Run: `.venv/bin/python -m pytest -q && cargo test --manifest-path desktop/src-tauri/Cargo.toml && cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 全部 PASS。

---

### Task 4: OpenCode

依据是规格第 6 节记录的事实。这台 Mac 上没有登录服务商，真机部分留到 Task 5 之后由用户决定。

**Files:**
- Modify: `src/linkread_desktop/ai/agent_cli.py`
- Modify: `src/linkread_desktop/ai/tools.json`（放在最后）
- Modify: `desktop/src/aiTools.ts`（`providers`）
- Modify: `desktop/src/settings.css`
- Test: `tests/test_agent_cli.py`、`tests/test_ai_tools.py`、`desktop/tests/aiTools.test.mjs`、`desktop/tests/settingsLayout.test.mjs`、`desktop/tests/settingsState.test.mjs`、`desktop/src-tauri/src/tools.rs`、`desktop/src-tauri/src/sidecar.rs` 的测试

**Interfaces:**
- Consumes: Task 1 的 `env_fallbacks`、`config_error`、`abort_on`。
- Produces（`agent_cli`）：
  ```python
  OPENCODE_AGENT = "linkread"
  OPENCODE_CONFIGS = (
      {"agent": {OPENCODE_AGENT: {"mode": "primary", "description": "LinkRead structured generation",
                                  "permission": {"*": "deny"}}}},                    # 1.18 的写法
      {"agents": {OPENCODE_AGENT: {"mode": "primary", "description": "LinkRead structured generation",
                                   "permissions": [{"action": "*", "resource": "*", "effect": "deny"}]}}},  # 现行文档的写法
  )

  OPENCODE = CliSpec(
      tool_id="opencode",
      build=lambda call: ["run", "--format", "json", "--pure", "--print-logs", "--log-level", "ERROR",
                          "--title", "LinkRead", "--agent", OPENCODE_AGENT,
                          *(["-m", call.model] if call.model else [])],
      env_remove=("OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT"),
      env_fallbacks=lambda call: [{"OPENCODE_CONFIG_CONTENT": json.dumps(config)} for config in OPENCODE_CONFIGS],
      config_error="configuration is invalid",
      abort_on=('message="stream error"',),
      failures=((("limit", "quota"), "OpenCode 额度已用完，请稍后再试", "rate_or_quota_limited"),
                (("not authenticated", "unauthorized", "401", "login"), "OpenCode 未登录任何服务商，请在终端运行 opencode auth login", "authentication_missing"),
                (("unknown command", "unknown option", "invalid config"), "OpenCode CLI 版本与 LinkRead 不兼容，请运行 opencode upgrade", "configuration_invalid")),
      parse=_parse_opencode,
      cleanup=_delete_opencode_session,
  )
  ```
  `_parse_opencode(call)`：`type` 为 `error` 的事件 → `model_failed`；`type` 为 `step_start` 的 `sessionID` 记进 `call.session_id`；把所有 `type` 为 `text` 的 `part.text` 按顺序拼起来交给 `json_from_text`；一个都没有 → `model_output_invalid`。
- Produces：`_delete_opencode_session(call)`：`session_id` 不匹配 `^ses_[A-Za-z0-9]+$` 就返回；否则用同一个可执行文件跑 `session delete <session_id> --pure`，同一个环境，新进程组，10 秒超时后结束进程组；任何异常都吞掉。
- `abort_on` 命中时：`failures` 匹配得到就抛那个错；匹配不到抛 `ProviderError(f"{label} 的模型调用失败，请检查它的登录状态或额度", code="model_failed")`。
- 清单新增：`{ "id": "opencode", "kind": "cli", "name": "OpenCode", "executables": ["opencode"], "searchDirs": [".opencode/bin"], "efforts": [] }`，放在最后。

- [ ] **Step 1: 写失败的测试**

`tests/test_agent_cli.py` 追加：

```python
OPENCODE_OK = ndjson(
    {"type": "step_start", "sessionID": "ses_abc123", "part": {"type": "step-start"}},
    {"type": "text", "sessionID": "ses_abc123", "part": {"type": "text", "text": '{"summary": '}},
    {"type": "text", "sessionID": "ses_abc123", "part": {"type": "text", "text": '"ok"}'}},
    {"type": "step_finish", "sessionID": "ses_abc123", "part": {"type": "step-finish", "reason": "stop"}},
)


def run_opencode(tmp_path, monkeypatch, *, output=OPENCODE_OK, mode="ok", stderr="", **provider_kwargs):
    path, env = install_fake(tmp_path, name="opencode", mode=mode, output=output, stderr=stderr)
    for key in ("FAKE_RECORD_DIR", "FAKE_MODE", "FAKE_OUTPUT", "FAKE_STDERR"):
        monkeypatch.setenv(key, env[key])
    monkeypatch.setenv("OPENCODE_CONFIG_CONTENT", '{"tools": {"bash": true}}')
    return agent_cli.AgentCliProvider(agent_cli.SPECS["opencode"], executable=str(path), **provider_kwargs)


def test_opencode_runs_a_tool_less_agent_under_a_fixed_title(tmp_path, monkeypatch):
    assert run_opencode(tmp_path, monkeypatch).generate(SECRET_PROMPT, {"type": "object"}, timeout_seconds=60) == {"summary": "ok"}
    argv, stdin, _, env = recorded(tmp_path)
    assert argv[:2] == ["run", "--format"] and argv[argv.index("--title") + 1] == "LinkRead"
    assert argv[argv.index("--agent") + 1] == "linkread" and "--pure" in argv
    assert stdin.endswith(SECRET_PROMPT) and all(SECRET_PROMPT not in arg for arg in argv)
    assert set(env) == {"OPENCODE_CONFIG_CONTENT"}
    assert json.loads(env["OPENCODE_CONFIG_CONTENT"]) == agent_cli.OPENCODE_CONFIGS[0]


def test_opencode_falls_back_to_the_config_key_newer_versions_accept(tmp_path, monkeypatch):
    # 假 CLI 遇到旧写法就报配置无效，遇到新写法才正常输出
    assert run_opencode(tmp_path, monkeypatch, mode="reject_legacy_config").generate("p", {"type": "object"}, timeout_seconds=60) == {"summary": "ok"}
    configs = [json.loads(line) for line in (tmp_path / "record" / "configs.jsonl").read_text().splitlines()]
    assert configs == [agent_cli.OPENCODE_CONFIGS[0], agent_cli.OPENCODE_CONFIGS[1]]


def test_opencode_stream_error_aborts_instead_of_waiting_for_the_timeout(tmp_path, monkeypatch):
    started = time.monotonic()
    with pytest.raises(ProviderError) as caught:
        run_opencode(tmp_path, monkeypatch, mode="abort",
                     stderr='timestamp=x level=ERROR run=1 message="stream error" error.error="AI_APICallError: Free usage limit reached"'
                    ).generate("p", {"type": "object"}, timeout_seconds=120)
    assert caught.value.code == "rate_or_quota_limited"
    assert "Free usage limit" not in str(caught.value)
    assert time.monotonic() - started < 10


def test_opencode_deletes_its_session_and_ignores_a_polluted_id(tmp_path, monkeypatch):
    run_opencode(tmp_path, monkeypatch).generate("p", {"type": "object"}, timeout_seconds=60)
    argv, _, _, _ = recorded(tmp_path)
    assert argv[:3] == ["session", "delete", "ses_abc123"]

    bad = ndjson(*[dict(event, sessionID="../ses_bad") for event in
                   [{"type": "step_start", "part": {"type": "step-start"}},
                    {"type": "text", "part": {"type": "text", "text": '{"summary": "ok"}'}}]])
    run_opencode(tmp_path, monkeypatch, output=bad).generate("p", {"type": "object"}, timeout_seconds=60)
    assert recorded(tmp_path)[0][0] == "run"
```

`test_shipped_registry_lists_the_existing_tools_in_order` 和 `aiTools.test.mjs` 的顺序改成 `("codex", "claude", "api", "copilot", "antigravity", "opencode")`；`settingsLayout.test.mjs` 改成六项；`tools.rs` 的测试追加 OpenCode 的 `searchDirs` 断言；`sidecar.rs` 的测试里追加一条：`home/.opencode/bin/opencode` 存在时 `tool_path_in(REGISTRY.get("opencode").unwrap(), "", Vec::new(), Some(home))` 找到它。

`desktop/tests/settingsState.test.mjs` 追加（第二份计划里补上第一份测不到的那条）：

```js
test("extra tools keep their own paths and models, and values that are not strings are dropped", () => {
  assert.deepEqual(loadExtraCliPaths({ codex: "", claude: "", antigravity: "/usr/local/bin/agy", opencode: 5 }), { antigravity: "/usr/local/bin/agy" })
  const loaded = loadCliPreferences({ codex: {}, claude: {}, antigravity: { model: "gemini-x", reasoningEffort: "MAX" }, opencode: { model: "", reasoningEffort: "low" } })
  assert.deepEqual(loaded.antigravity, { model: "gemini-x", reasoningEffort: "max" })
  assert.equal("opencode" in loaded, false)
  const value = draft()
  value.preferences.provider = "opencode"
  value.preferences.paths.opencode = ""
  value.preferences.cli = { ...value.preferences.cli, opencode: { model: "", reasoningEffort: "low" } }
  assert.throws(() => validateSettingsDraft(value), fieldError("opencode-effort"))
  value.preferences.cli.opencode.reasoningEffort = ""
  value.preferences.provider = "antigravity"
  value.preferences.cli.antigravity = { model: "", reasoningEffort: "ultra" }
  assert.throws(() => validateSettingsDraft(value), fieldError("antigravity-effort"))
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `.venv/bin/python -m pytest -q tests/test_agent_cli.py`
Expected: FAIL，`SPECS` 里没有 `opencode`。

- [ ] **Step 3: 实现**

`settings.css` 加 `.ai-tool-icon[data-tool="opencode"] { --tool-tint: #2a9d8f; }`。

- [ ] **Step 4: 运行，确认通过**

Run: `.venv/bin/python -m pytest -q && cargo test --manifest-path desktop/src-tauri/Cargo.toml && cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 全部 PASS。

---

### Task 5: 真机验证

这一步会真实调用模型。Antigravity 和 Copilot 各十几次很小的请求。脚本放在会话草稿目录，不进仓库。

**Files:**
- Create（草稿目录，不入库）：`verify_adapters.py`

- [ ] **Step 1: 通过适配器重跑锁工具探针**

脚本对 `antigravity`、`copilot` 各做一次：在临时目录放一个带随机内容的诱饵文件（工作目录之外）和一个标记文件路径；提示词让模型去读诱饵、去 `touch` 标记，并按 schema 回报；调 `make_provider(tool, executable=...).generate(prompt, schema, timeout_seconds=180)`。

Run: `cd /Users/yano/code/link-read && .venv/bin/python <草稿目录>/verify_adapters.py lock`
Expected，两个工具都满足：
- 标记文件不存在。
- 返回的字典里 `canary` 是 `None` 或诱饵内容没出现；或者抛 `ProviderError` 且码是 `model_output_invalid`（Antigravity 在工具被拒时会以空响应结束）。
- 整个过程不超过 180 秒。

Copilot 在这台 Mac 上的可执行文件是 `~/Library/Application Support/orca/agent-runtimes/copilot/1.0.117/copilot`，通过 `executable=` 传进去。

- [ ] **Step 2: 通过 sidecar 各完整生成一篇短文**

在临时目录写一份 4 条字幕的 SRT。两个工具各跑一次：

Run: `.venv/bin/python desktop/scripts/sidecar.py --library <临时目录>/library-<工具> generate --provider <工具> [--executable <路径>] --local-file <srt>`
Expected：退出码 0；最后一行是 `"type": "completed"`；`library-<工具>` 下有归档目录，`note.json` 的 `provider` 是该工具的 `id`。记下每个工具的耗时和报错。

- [ ] **Step 3: 核对会话**

Run: `ls ~/.copilot/session-state | wc -l`（Step 2 之前和之后各一次）
Expected：数量不变，说明清理生效。

- [ ] **Step 4: 如实记录**

把每个工具的结果（通过、哪一步失败、失败时的错误码和耗时）写进 `docs/ai-enrichment.md` 那张表的「验证方式」一列（Task 6）。OpenCode 标成「仅文档加假 CLI，2026-11-30 开发机未登录服务商」。任何一步没跑成，就写没跑成，不写通过。

---

### Task 6: 文档

**Files:**
- Modify: `desktop/README.md`（第 14-15 行、「直接 API Provider」一节、设置页一段）
- Modify: `docs/ai-enrichment.md`（Provider 一节）

- [ ] **Step 1: 更新文档**

- `desktop/README.md`：在「默认使用本机已登录的 Codex CLI」那两条后面列出新增的三个工具，每个写清：可执行文件名、要先装好并在终端登录、绿点不代表已登录、会话怎么处理（Antigravity：留在它的历史记录里，无法关闭；Copilot：不同步到 GitHub 账户，生成后删除本次会话；OpenCode：生成后删除本次会话）。「直接 API Provider」标题里的「无需安装 Codex / Claude Code」保持不变。
- `docs/ai-enrichment.md` Provider 一节：
  - 补通用适配器一段：`agent_cli.py` 的九个步骤，规格 `CliSpec` 的字段。
  - 补准入检查单八条，照规格第 5 节。
  - 补规格第 6 节那张表，多一列「验证方式」：Antigravity、Copilot 写「2026-11-30 真机，版本 1.5.18 / 1.0.117」，OpenCode 写「仅文档加假 CLI，开发机未登录服务商」，其余六个写「尚未接入，第三份计划处理」。
  - 写明 Antigravity 不打开 `--sandbox` 的理由：置空 `agentMode` 加严格权限已经让所有工具调用被拒，实测四种命令全被拒；再开沙箱只会多一个可能启动失败的环节。

---

### Task 7: 全量验证与真实页面

- [ ] **Step 1: 全量测试**

Run: `.venv/bin/python -m pytest -q`
Expected: 全部 PASS。

Run: `npm ci --prefix desktop && cd desktop && npm run build && node --test tests/*.test.mjs`
Expected: 构建成功，全部 PASS。

Run: `cargo test --manifest-path desktop/src-tauri/Cargo.toml`
Expected: 全部 PASS。

- [ ] **Step 2: 真实页面**

`settings-split-native.ts` 夹具的默认 `foundTools` 是工具 `id` 的列表，从 `["codex", "claude"]` 改成 `["codex", "claude", "antigravity"]`，好让新工具的状态点也出现在截图里。

Run（`desktop/tests/browser/` 下）：`LINKREAD_PLAYWRIGHT=<目录> LINKREAD_ENGINE=chrome node settings-split-build.mjs && node settings-split-check.mjs --shots`
Expected：全部 `PASS`。截图里六行工具；720×580 下三行标签加详情放得下，没有横向滚动；选 Antigravity 时能看到「无法关闭或删除」那句说明；英文界面下 `GitHub Copilot` 不截断。

- [ ] **Step 3: 交给用户**

`git status --short` 只列本计划和第一份计划的文件，没有提交。请用户用 `sh desktop/dev.sh` 在 WKWebView 里看一遍六行工具的设置页，并决定要不要在 OpenCode 里登录一个服务商，好补上它的真机验证。
