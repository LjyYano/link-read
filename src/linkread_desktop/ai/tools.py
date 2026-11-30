"""Validated registry of AI tools, shared by the Python, Rust, and web runtimes.

`tools.json` is the single source of truth for which AI tools LinkRead knows
about. Each runtime embeds the same manifest and validates it against the
same eight rules; this module is the Python side and exposes the lookup
helpers the CLI layer builds on.
"""

import dataclasses
import importlib.resources
import json
import re

EFFORT_VOCABULARY: tuple[str, ...] = ("minimal", "low", "medium", "high", "xhigh", "max", "ultra")

_REGISTRY_VERSION = 1
_ID_PATTERN = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
_TOOL_KEYS = frozenset({"id", "kind", "name", "nameEn", "executables", "searchDirs", "efforts"})
_CLI_EXCLUSIVE_KEYS = ("executables", "searchDirs", "efforts")
_MAX_NAME_CHARS = 64
_MAX_EXECUTABLE_BYTES = 255


class RegistryError(ValueError):
    """The tool registry manifest violates one of the shared validation rules."""


@dataclasses.dataclass(frozen=True)
class ToolSpec:
    id: str
    kind: str
    name: str
    name_en: str
    executables: tuple[str, ...] = ()
    search_dirs: tuple[str, ...] = ()
    efforts: tuple[str, ...] = ()


def _checked_label(tool_id: str, key: str, value: object) -> str:
    if not isinstance(value, str) or not value:
        raise RegistryError(f"rule 5: tool '{tool_id}' {key} must be a non-empty string")
    if len(value) > _MAX_NAME_CHARS:
        raise RegistryError(f"rule 5: tool '{tool_id}' {key} must be at most {_MAX_NAME_CHARS} characters")
    return value


def _string_list(tool_id: str, key: str, entries: object) -> tuple[str, ...]:
    if not isinstance(entries, list):
        raise RegistryError(f"rule 6: tool '{tool_id}' {key} must be an array")
    for item in entries:
        if not isinstance(item, str) or not item:
            raise RegistryError(f"rule 6: tool '{tool_id}' {key} entries must be non-empty strings")
    return tuple(entries)


def _checked_executables(tool_id: str, entries: object) -> tuple[str, ...]:
    if entries is None:
        raise RegistryError(f"rule 6: cli tool '{tool_id}' needs a non-empty executables array")
    executables = _string_list(tool_id, "executables", entries)
    if not executables:
        raise RegistryError(f"rule 6: cli tool '{tool_id}' needs a non-empty executables array")
    for item in executables:
        if "/" in item:
            raise RegistryError(f"rule 6: tool '{tool_id}' executable must not contain '/': '{item}'")
        if item.startswith("-"):
            raise RegistryError(f"rule 6: tool '{tool_id}' executable must not start with '-': '{item}'")
        if len(item.encode("utf-8")) > _MAX_EXECUTABLE_BYTES:
            raise RegistryError(f"rule 6: tool '{tool_id}' executable exceeds {_MAX_EXECUTABLE_BYTES} bytes: '{item}'")
    return executables


def _checked_search_dirs(tool_id: str, entries: object) -> tuple[str, ...]:
    dirs = _string_list(tool_id, "searchDirs", entries)
    for item in dirs:
        if item.startswith("/") or item.endswith("/"):
            raise RegistryError(f"rule 6: tool '{tool_id}' search dir must not start or end with '/': '{item}'")
        if any(segment in (".", "..") for segment in item.split("/")):
            raise RegistryError(f"rule 6: tool '{tool_id}' search dir must not contain '.' or '..' segments: '{item}'")
    return dirs


def _checked_efforts(tool_id: str, entries: object) -> tuple[str, ...]:
    efforts = _string_list(tool_id, "efforts", entries)
    for item in efforts:
        if item not in EFFORT_VOCABULARY:
            raise RegistryError(f"rule 6: tool '{tool_id}' effort '{item}' is outside the vocabulary {EFFORT_VOCABULARY}")
    return efforts


def load_registry(text: str) -> tuple[ToolSpec, ...]:
    """Parse and validate a registry manifest; raise RegistryError on any violation."""
    try:
        data = json.loads(text)
    except ValueError as error:
        raise RegistryError(f"registry is not valid JSON: {error}") from error
    if not isinstance(data, dict):
        raise RegistryError("rule 1: registry top level must be an object")
    version = data.get("version")
    if isinstance(version, bool) or version != _REGISTRY_VERSION:
        raise RegistryError("rule 1: registry version must be 1")
    entries = data.get("tools")
    if not isinstance(entries, list) or not entries:
        raise RegistryError("rule 1: registry tools must be a non-empty array")

    specs: list[ToolSpec] = []
    seen_ids: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise RegistryError("rule 2: each tool must be an object")
        unknown_keys = sorted(set(entry) - _TOOL_KEYS)
        if unknown_keys:
            raise RegistryError(f"rule 2: tool has unknown keys: {unknown_keys}")
        tool_id = entry.get("id")
        if not isinstance(tool_id, str) or not _ID_PATTERN.fullmatch(tool_id):
            raise RegistryError(f"rule 3: tool id must match {_ID_PATTERN.pattern}: {tool_id!r}")
        if tool_id in seen_ids:
            raise RegistryError(f"rule 3: duplicate tool id '{tool_id}'")
        seen_ids.add(tool_id)
        kind = entry.get("kind")
        if kind not in ("cli", "api"):
            raise RegistryError(f"rule 4: tool '{tool_id}' kind must be 'cli' or 'api', got {kind!r}")
        name = _checked_label(tool_id, "name", entry.get("name"))
        name_en = ""
        if "nameEn" in entry:
            name_en = _checked_label(tool_id, "nameEn", entry["nameEn"])
        if kind == "cli":
            executables = _checked_executables(tool_id, entry.get("executables"))
            search_dirs = _checked_search_dirs(tool_id, entry["searchDirs"]) if "searchDirs" in entry else ()
            efforts = _checked_efforts(tool_id, entry["efforts"]) if "efforts" in entry else ()
        else:
            present_keys = [key for key in _CLI_EXCLUSIVE_KEYS if key in entry]
            if present_keys:
                raise RegistryError(f"rule 7: api tool '{tool_id}' must not define {present_keys}")
            executables = search_dirs = efforts = ()
        specs.append(ToolSpec(id=tool_id, kind=kind, name=name, name_en=name_en,
                              executables=executables, search_dirs=search_dirs, efforts=efforts))

    api_specs = [spec for spec in specs if spec.kind == "api"]
    if len(api_specs) != 1 or api_specs[0].id != "api":
        raise RegistryError("rule 8: exactly one api tool is required and its id must be 'api'")
    by_id = {spec.id: spec for spec in specs}
    for required_id in ("codex", "claude"):
        spec = by_id.get(required_id)
        if spec is None or spec.kind != "cli":
            raise RegistryError(f"rule 8: a cli tool with id '{required_id}' is required")
    return tuple(specs)


TOOLS: tuple[ToolSpec, ...] = load_registry(
    importlib.resources.files("linkread_desktop.ai").joinpath("tools.json").read_text(encoding="utf-8")
)
_BY_ID: dict[str, ToolSpec] = {spec.id: spec for spec in TOOLS}


def tool_ids() -> tuple[str, ...]:
    """Every tool id in manifest order."""
    return tuple(spec.id for spec in TOOLS)


def cli_tool_ids() -> tuple[str, ...]:
    """Ids of the CLI tools, in manifest order."""
    return tuple(spec.id for spec in TOOLS if spec.kind == "cli")


def tool(tool_id: str) -> ToolSpec:
    """Return the tool with the given id; raises KeyError when unknown."""
    return _BY_ID[tool_id]


def is_tool_id(value: object) -> bool:
    """Whether the value is a known tool id."""
    return isinstance(value, str) and value in _BY_ID
