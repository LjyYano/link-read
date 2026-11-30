"""Backends emit English diagnostics only, and the zh-CN catalog can translate every one of them.

The sidecar and the Rust shell send English text to the React UI, which translates it with
``desktop/src/locales/zh-CN.ts`` (keys are the English strings; ``{0}``/``{1}`` mark the dynamic
parts). A diagnostic missing from that catalog would appear in English inside the Chinese
interface, so the sources are scanned here instead of trusting a unit test per call site.
"""

import ast
from functools import cache
from itertools import product
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / "src" / "linkread_desktop"
RUST = ROOT / "desktop" / "src-tauri" / "src"
CATALOG = ROOT / "desktop" / "src" / "locales" / "zh-CN.ts"

HAN = re.compile(r"[\u4e00-\u9fff]")
SLOT = re.compile(r"(\{\d+\})")
# Mirrors language.ts: a catalog template with less fixed text than this is never matched on the wire.
MIN_TEMPLATE_LITERAL = 8
DYNAMIC = "\0"
BUILTIN_ERRORS = {"BaseException", "Exception", "ValueError", "RuntimeError", "OSError", "TypeError", "KeyError"}


def unescape(literal: str) -> str:
    escapes = {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "0": "\0", "v": "\v"}
    return re.sub(r"\\(u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))", lambda match: (
        chr(int(match.group(2), 16)) if match.group(2) else chr(int(match.group(3), 16)) if match.group(3)
        else chr(int(match.group(4), 16)) if match.group(4) else escapes.get(match.group(5), match.group(5))), literal)


def segments(text: str, slot: str = r"\{\d+\}", escapes: tuple[str, ...] = ()) -> tuple[str, ...]:
    """The fixed parts of a message template, with DYNAMIC where each dynamic part goes.

    ``escapes`` lists two-character sequences that stand for their first character
    (``%%`` in Python format strings, ``{{`` and ``}}`` in Rust).
    """
    for index, escape in enumerate(escapes):
        text = text.replace(escape, "\x01" * (index + 1))
    parts = re.split(f"({slot})", text)
    for index, escape in reversed(list(enumerate(escapes))):
        parts = [part.replace("\x01" * (index + 1), escape[0]) for part in parts]
    return tuple(DYNAMIC if index % 2 else part for index, part in enumerate(parts))


def trimmed(parts: tuple[str, ...]) -> tuple[str, ...]:
    """A template's fixed parts without the empty ones a leading or trailing slot leaves behind."""
    while parts and parts[0] == "":
        parts = parts[1:]
    while parts and parts[-1] == "":
        parts = parts[:-1]
    return parts


def literal_length(parts: tuple[str, ...]) -> int:
    return sum(len(part) for part in parts if part != DYNAMIC)


def report(violations: dict[Path, list[str]], title: str) -> str:
    lines = [f"{path.relative_to(ROOT)}:{detail}" for path, details in sorted(violations.items()) for detail in details]
    return f"{title} ({len(lines)}):\n" + "\n".join(lines)


# Model-output and document validation details that were English before the backends went
# English-only; the Chinese interface has never translated them.
ENGLISH_ONLY = (
    "reading emphasis must be a continuous phrase in the paragraph", "unknown AI tool",
    "chapter fields must not be whitespace-only", "summary must not be whitespace-only",
    "chapter timestamp/index is not grounded in transcript", "chapters must be in strictly increasing source order",
    "highlight segment span invalid", "highlight text or timestamp differs from original transcript",
    "reading paragraphs must cover the complete original transcript",
    "reading paragraph source spans must cover every cue exactly once",
    "reading paragraph differs from source beyond punctuation/whitespace", "end_ms cannot be earlier than start_ms",
    "segment text cannot be blank", "segments must be sorted by start_ms", "content must be a string",
    "missing choices", "missing message", "missing, duplicated or out-of-order block indexes",
    "metadata is too large", "invalid metadata", "invalid metadata file", "state is too large",
    "invalid reading state", "metadata must be an object", "Unsupported subtitle format: {0}",
    "mismatched episode offer", "no public audio episode", "title missing", "cue is not an object",
    "timestamp cannot be boolean", "timestamp must be finite", "invalid timestamp range",
    "JSON root must be an object", "source notes too large", "invalid source notes size/type",
    "Reading edition does not match its original transcript", "Translation must cover each index exactly once",
)


def untranslated(sites: list[tuple[Path, int, tuple[str, ...], str]]) -> dict[Path, list[str]]:
    known = {trimmed(segments(key)) for key in catalog()} | {trimmed(segments(text)) for text in ENGLISH_ONLY}
    violations: dict[Path, list[str]] = {}
    for path, line, parts, text in sites:
        parts = trimmed(parts)
        dynamic = parts.count(DYNAMIC)
        if dynamic < len(parts) and (parts not in known or dynamic and literal_length(parts) < MIN_TEMPLATE_LITERAL):
            violations.setdefault(path, []).append(f"{line}: no catalog entry for {text[:110]!r}")
    return violations


# --- catalog ---

def read_catalog(path: Path) -> dict[str, str]:
    entries: dict[str, str] = {}
    entry = re.compile(r'^\s*"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,?\s*$')
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        stripped = line.strip()
        if not stripped or stripped.startswith(("/", "export ", "import ", "name:", "messages:")) or stripped in ("},", "}"):
            continue
        match = entry.match(line)
        assert match, f"{path.name}:{number}: not a catalog entry: {stripped}"
        key, value = (unescape(group) for group in match.groups())
        assert key not in entries, f"{path.name}:{number}: duplicate catalog key: {key!r}"
        slots = [int(slot[1:-1]) for slot in SLOT.findall(key)]
        assert slots == list(range(len(slots))), f"{path.name}:{number}: slots out of order: {key!r}"
        entries[key] = value
    return entries


@cache
def catalog() -> dict[str, str]:
    return read_catalog(CATALOG)


def test_every_catalog_key_is_unique_and_numbers_its_slots_in_order():
    assert len(catalog()) > 100


# --- Python sidecar ---

def exception_names() -> set[str]:
    """Every exception class the package defines, found by inheritance rather than by naming convention."""
    bases: dict[str, list[str]] = {}
    for path in PACKAGE.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ClassDef):
                bases[node.name] = [getattr(base, "id", getattr(base, "attr", ""))
                                    for base in node.bases if isinstance(base, (ast.Name, ast.Attribute))]

    def inherits(name: str, seen: frozenset[str] = frozenset()) -> bool:
        if name in BUILTIN_ERRORS:
            return True
        return name not in seen and name in bases and any(inherits(base, seen | {name}) for base in bases[name])

    return {name for name in bases if inherits(name)}


def shapes(node: ast.expr) -> list[tuple[str, ...]]:
    """The fixed parts of every message an expression can produce; (DYNAMIC,) when none is fixed."""
    if isinstance(node, ast.Constant):
        return [(node.value,)] if isinstance(node.value, str) else [(DYNAMIC,)]
    if isinstance(node, ast.IfExp):
        return shapes(node.body) + shapes(node.orelse)
    if isinstance(node, ast.BoolOp):
        return [part for value in node.values for part in shapes(value)]
    if isinstance(node, ast.JoinedStr):
        return [concat(*groups) for groups in product(*(shapes(value) for value in node.values))]
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod):
        template = node.left.value if isinstance(node.left, ast.Constant) and isinstance(node.left.value, str) else None
        if template is None:
            return [(DYNAMIC,)]
        return [segments(template, r"%[-+ #0]*\d*(?:\.\d+)?[diouxXeEfFgGcrsa]", ("%%",))]
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "format"
            and isinstance(node.func.value, ast.Constant) and isinstance(node.func.value.value, str)):
        return [segments(node.func.value.value, r"\{[^{}]*\}")]
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return [concat(left, right) for left in shapes(node.left) for right in shapes(node.right)]
    return [(DYNAMIC,)]


def concat(*groups: tuple[str, ...]) -> tuple[str, ...]:
    parts: list[str] = []
    for group in groups:
        for part in group:
            if parts and parts[-1] != DYNAMIC and part != DYNAMIC:
                parts[-1] += part
            else:
                parts.append(part)
    return tuple(parts)


def message_argument(call: ast.Call) -> ast.expr | None:
    if call.args:
        return call.args[0]
    return next((keyword.value for keyword in call.keywords if keyword.arg == "message"), None)


@cache
def python_sites() -> list[tuple[Path, int, ast.expr, bool]]:
    """(file, line, message expression, needs a catalog entry) for every diagnostic in the sidecar."""
    errors = exception_names() | BUILTIN_ERRORS
    sites: list[tuple[Path, int, ast.expr, bool]] = []
    seen: set[int] = set()

    def add(node: ast.expr | None, path: Path, needs_key: bool = True) -> None:
        if node is not None and id(node) not in seen:
            seen.add(id(node))
            sites.append((path, node.lineno, node, needs_key))

    for path in sorted(PACKAGE.rglob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Call):
                name = getattr(node.func, "id", getattr(node.func, "attr", ""))
                if name in errors:
                    # The bundled registry's validation errors are internal.
                    add(message_argument(node), path, needs_key=name != "RegistryError")
                elif name == "report":
                    add(node.args[2] if len(node.args) > 2 else message_argument(node), path)
                elif name in {"_emit", "ProgressEvent"}:
                    keyword = next((item.value for item in node.keywords if item.arg == "message"), None)
                    if keyword is not None:
                        add(keyword, path)
                # Command-line help stays English only: the app never shows it.
                for keyword in node.keywords:
                    if keyword.arg in {"help", "description"}:
                        add(keyword.value, path, needs_key=False)
            elif isinstance(node, ast.Assign) and any(
                    isinstance(target, ast.Name) and target.id in {"message", "msg"} for target in node.targets):
                add(node.value, path)
    return sites


def python_templates() -> list[tuple[Path, int, tuple[str, ...], str]]:
    return [(path, line, parts, ast.unparse(node)) for path, line, node, needs_key in python_sites()
            if needs_key for parts in shapes(node)]


def test_python_diagnostics_are_english():
    violations: dict[Path, list[str]] = {}
    for path, line, node, _ in python_sites():
        if any(HAN.search(part) for parts in shapes(node) for part in parts if part != DYNAMIC):
            violations.setdefault(path, []).append(f"{line}: {ast.unparse(node)[:110]}")
    assert not violations, report(violations, "Chinese diagnostics remain in the Python sidecar")


def test_python_diagnostics_have_a_chinese_catalog_entry():
    violations = untranslated(python_templates())
    assert not violations, report(violations, "Python diagnostics that the zh-CN catalog cannot translate")


# --- Rust shell ---

RAW_STRING = re.compile(r'b?r(#*)"')
CHAR = re.compile(r"'(?:\\.|[^\\'])'")


def is_message(prefix: str) -> bool:
    """Whether a Rust string literal is a diagnostic for the user.

    ``prefix`` is the code right before the literal. A message is built in place (Err("…"),
    details("…", error), ok_or("…"), Failure::core("…")), stored as one (`let invalid = || "…"`,
    `message: "…"`), returned from a function, or handed to a helper after its other arguments.
    """
    if re.search(r"\b(?:Err|details|ok_or|context|core|Other|Corrupt)\(\s*(?:format!\(\s*)?$"
                 r"|[={]\s*\|\|?\s*$|\bmessage:\s*$|\{\s*format!\(\s*$"
                 r"|\b(?:map_err|ok_or_else)\(\s*\|[^|]*\|\s*(?:format!\(\s*)?$", prefix):
        return True
    return bool(re.search(
        r"\b(?:ensure_private_dir|unavailable)\([^\n]*,\s*$"
        r"|\bDuration::from_(?:secs|millis)\(\d+\),\s*$"
        r"|\bQueryOutputError::\w+\s*=>\s*$"
        r"|\b(?:let (?:failed|timeout) =|fn size_error\(\) -> String \{)\s*$", prefix,
    ))


def rust_comment(code: str, position: int) -> str | None:
    if code.startswith("//", position):
        end = code.find("\n", position)
        return code[position:len(code) if end < 0 else end]
    if code.startswith("/*", position):
        end = code.find("*/", position + 2)
        return code[position:len(code) if end < 0 else end + 2]
    return None


def rust_string_end(code: str, start: int, raw: re.Match | None) -> int | None:
    """Offset of the closing quote of the string that starts at ``start``, or None when it is never closed."""
    if raw:
        return code.find(f'"{raw.group(1)}', raw.end())
    end, escaped = start + 1, False
    while end < len(code):
        if code[end] == '"' and not escaped:
            return end
        escaped = code[end] == "\\" and not escaped
        end += 1
    return None


def rust_scan(code: str) -> tuple[str, list[tuple[int, str]]]:
    """The code with comments blanked out, and (offset, unescaped text) for each string literal."""
    out: list[str] = []
    literals: list[tuple[int, str]] = []
    position = 0
    while position < len(code):
        comment = rust_comment(code, position)
        if comment is not None:
            out.append(re.sub(r"[^\n]", " ", comment))
            position += len(comment)
            continue
        raw = RAW_STRING.match(code, position) if code[position] in "br" and (
            position == 0 or not re.match(r"\w", code[position - 1])) else None
        end = rust_string_end(code, position, raw) if raw or code[position] == '"' else None
        character = CHAR.match(code, position)
        if end is None:
            text = character.group(0) if character else code[position]
            out.append(text)
            position += len(text)
            continue
        opening, closing = (raw.end(), 1 + len(raw.group(1))) if raw else (position + 1, 1)
        out.append(code[position:end + closing])
        literals.append((position, code[opening:end] if raw else unescape(code[opening:end])))
        position = end + closing
    return "".join(out), literals


def rust_files() -> list[tuple[Path, str]]:
    """Production code of each file: everything before the first `#[cfg(test)] mod …`."""
    files = []
    for path in sorted(RUST.glob("*.rs")):
        code = path.read_text(encoding="utf-8")
        module = re.search(r"#\[cfg\(test\)\](?:\s*#\[[^\]]*\])*\s*(?:pub\s+)?mod\s+\w+\s*\{", code)
        files.append((path, code[:module.start()] if module else code))
    return files


def rust_message_sites() -> list[tuple[Path, int, tuple[str, ...], str]]:
    sites: list[tuple[Path, int, tuple[str, ...], str]] = []
    for path, source in rust_files():
        # The updater returns machine codes, the registry reports internal validation,
        # and the native interface uses its own table.
        if path.name in {"app_updates.rs", "tools.rs", "desktop_menu.rs", "i18n.rs"}:
            continue
        code, literals = rust_scan(source)
        for offset, text in literals:
            if text in {"update_busy", "{message} ({error})"}:
                continue
            prefix = code[max(0, offset - 200):offset].split(";")[-1]
            if is_message(prefix):
                sites.append((path, code.count("\n", 0, offset) + 1,
                              segments(text, r"\{[^{}]*\}", ("{{", "}}")), text))
    return sites


def test_rust_shell_user_facing_strings_are_english():
    violations: dict[Path, list[str]] = {}
    for path, source in rust_files():
        for _, text in rust_scan(source)[1]:
            if HAN.search(text) and path.name != "i18n.rs":
                violations.setdefault(path, []).append(repr(text[:100]))
    assert not violations, report(violations, "Chinese text remains in the Rust shell outside i18n.rs")


def test_rust_shell_diagnostics_have_a_chinese_catalog_entry():
    violations = untranslated(rust_message_sites())
    assert not violations, report(violations, "Rust diagnostics that the zh-CN catalog cannot translate")
