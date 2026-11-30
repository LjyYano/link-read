//! Validated registry of AI tools, shared by the Python, Rust, and web runtimes.
//!
//! `tools.json` is the single source of truth for which AI tools LinkRead knows
//! about. This module embeds the manifest at compile time and validates it
//! against the same eight rules as the Python reader in
//! `linkread_desktop.ai.tools`.
use std::{collections::HashSet, sync::LazyLock};

use serde_json::Value;

pub const EFFORT_VOCABULARY: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

const REGISTRY_VERSION: f64 = 1.0;
const MAX_NAME_CHARS: usize = 64;
const MAX_EXECUTABLE_BYTES: usize = 255;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ToolKind {
    Cli,
    Api,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolSpec {
    pub id: String,
    pub kind: ToolKind,
    pub name: String,
    pub name_en: String,
    pub executables: Vec<String>,
    pub search_dirs: Vec<String>,
    pub efforts: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Registry {
    tools: Vec<ToolSpec>,
}

impl Registry {
    /// Parse and validate a registry manifest; the error names the violated rule.
    pub fn parse(text: &str) -> Result<Registry, String> {
        let data: Value = serde_json::from_str(text)
            .map_err(|error| format!("registry is not valid JSON: {error}"))?;
        let object = data
            .as_object()
            .ok_or("rule 1: registry top level must be an object")?;
        if object.get("version").and_then(Value::as_f64) != Some(REGISTRY_VERSION) {
            return Err("rule 1: registry version must be 1".into());
        }
        let entries = object
            .get("tools")
            .and_then(Value::as_array)
            .filter(|entries| !entries.is_empty())
            .ok_or("rule 1: registry tools must be a non-empty array")?;
        let mut tools = Vec::with_capacity(entries.len());
        let mut seen_ids = HashSet::new();
        for entry in entries {
            tools.push(parse_tool(entry, &mut seen_ids)?);
        }
        let api_ids: Vec<&str> = tools
            .iter()
            .filter(|tool| tool.kind == ToolKind::Api)
            .map(|tool| tool.id.as_str())
            .collect();
        if api_ids != ["api"] {
            return Err("rule 8: exactly one api tool is required and its id must be 'api'".into());
        }
        for required_id in ["codex", "claude"] {
            match tools.iter().find(|tool| tool.id == required_id) {
                Some(tool) if tool.kind == ToolKind::Cli => {}
                _ => return Err(format!("rule 8: a cli tool with id '{required_id}' is required")),
            }
        }
        Ok(Registry { tools })
    }

    pub fn get(&self, id: &str) -> Option<&ToolSpec> {
        self.tools.iter().find(|tool| tool.id == id)
    }

    /// Every tool id in manifest order.
    #[cfg(test)]
    fn ids(&self) -> Vec<&str> {
        self.tools.iter().map(|tool| tool.id.as_str()).collect()
    }

    /// The CLI tools, in manifest order.
    #[cfg(test)]
    fn cli_tools(&self) -> impl Iterator<Item = &ToolSpec> {
        self.tools.iter().filter(|tool| tool.kind == ToolKind::Cli)
    }

    pub fn is_tool_id(&self, id: &str) -> bool {
        self.get(id).is_some()
    }
}

/// Embedded copy of the shared manifest, validated once on first use.
pub static REGISTRY: LazyLock<Registry> = LazyLock::new(|| {
    Registry::parse(include_str!("../../../src/linkread_desktop/ai/tools.json"))
        .expect("tools.json is valid")
});

/// Whether the id matches `^[a-z0-9]+(?:-[a-z0-9]+)*$` without a regex engine.
fn is_valid_tool_id(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('-')
        && !id.ends_with('-')
        && !id.contains("--")
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn parse_tool(entry: &Value, seen_ids: &mut HashSet<String>) -> Result<ToolSpec, String> {
    let object = entry
        .as_object()
        .ok_or("rule 2: each tool must be an object")?;
    for key in object.keys() {
        if !matches!(
            key.as_str(),
            "id" | "kind" | "name" | "nameEn" | "executables" | "searchDirs" | "efforts"
        ) {
            return Err(format!("rule 2: tool has unknown keys: ['{key}']"));
        }
    }
    let Some(tool_id) = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| is_valid_tool_id(id))
    else {
        return Err("rule 3: tool id must match ^[a-z0-9]+(?:-[a-z0-9]+)*$".into());
    };
    if !seen_ids.insert(tool_id.to_owned()) {
        return Err(format!("rule 3: duplicate tool id '{tool_id}'"));
    }
    let kind = match object.get("kind").and_then(Value::as_str) {
        Some("cli") => ToolKind::Cli,
        Some("api") => ToolKind::Api,
        other => {
            return Err(format!(
                "rule 4: tool '{tool_id}' kind must be 'cli' or 'api', got {other:?}"
            ))
        }
    };
    let name = checked_label(tool_id, "name", object.get("name"))?;
    let name_en = match object.get("nameEn") {
        Some(value) => checked_label(tool_id, "nameEn", Some(value))?,
        None => String::new(),
    };
    let (executables, search_dirs, efforts) = match kind {
        ToolKind::Cli => (
            checked_executables(tool_id, object.get("executables"))?,
            checked_search_dirs(tool_id, object.get("searchDirs"))?,
            checked_efforts(tool_id, object.get("efforts"))?,
        ),
        ToolKind::Api => {
            for key in ["executables", "searchDirs", "efforts"] {
                if object.contains_key(key) {
                    return Err(format!("rule 7: api tool '{tool_id}' must not define {key}"));
                }
            }
            (Vec::new(), Vec::new(), Vec::new())
        }
    };
    Ok(ToolSpec {
        id: tool_id.to_owned(),
        kind,
        name,
        name_en,
        executables,
        search_dirs,
        efforts,
    })
}

fn checked_label(tool_id: &str, key: &str, value: Option<&Value>) -> Result<String, String> {
    let Some(text) = value.and_then(Value::as_str).filter(|text| !text.is_empty()) else {
        return Err(format!("rule 5: tool '{tool_id}' {key} must be a non-empty string"));
    };
    if text.chars().count() > MAX_NAME_CHARS {
        return Err(format!(
            "rule 5: tool '{tool_id}' {key} must be at most {MAX_NAME_CHARS} characters"
        ));
    }
    Ok(text.to_owned())
}

fn string_list(tool_id: &str, key: &str, value: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Err(format!("rule 6: tool '{tool_id}' {key} must be an array"));
    };
    let mut entries = Vec::with_capacity(items.len());
    for item in items {
        let Some(text) = item.as_str().filter(|text| !text.is_empty()) else {
            return Err(format!(
                "rule 6: tool '{tool_id}' {key} entries must be non-empty strings"
            ));
        };
        entries.push(text.to_owned());
    }
    Ok(entries)
}

fn checked_executables(tool_id: &str, value: Option<&Value>) -> Result<Vec<String>, String> {
    let executables = string_list(tool_id, "executables", value)?;
    if executables.is_empty() {
        return Err(format!(
            "rule 6: cli tool '{tool_id}' needs a non-empty executables array"
        ));
    }
    for executable in &executables {
        if executable.contains('/') {
            return Err(format!(
                "rule 6: tool '{tool_id}' executable must not contain '/': '{executable}'"
            ));
        }
        if executable.starts_with('-') {
            return Err(format!(
                "rule 6: tool '{tool_id}' executable must not start with '-': '{executable}'"
            ));
        }
        if executable.len() > MAX_EXECUTABLE_BYTES {
            return Err(format!(
                "rule 6: tool '{tool_id}' executable exceeds {MAX_EXECUTABLE_BYTES} bytes: '{executable}'"
            ));
        }
    }
    Ok(executables)
}

fn checked_search_dirs(tool_id: &str, value: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let dirs = string_list(tool_id, "searchDirs", Some(value))?;
    for dir in &dirs {
        if dir.starts_with('/') || dir.ends_with('/') {
            return Err(format!(
                "rule 6: tool '{tool_id}' search dir must not start or end with '/': '{dir}'"
            ));
        }
        if dir.split('/').any(|segment| segment == "." || segment == "..") {
            return Err(format!(
                "rule 6: tool '{tool_id}' search dir must not contain '.' or '..' segments: '{dir}'"
            ));
        }
    }
    Ok(dirs)
}

fn checked_efforts(tool_id: &str, value: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let efforts = string_list(tool_id, "efforts", Some(value))?;
    for effort in &efforts {
        if !EFFORT_VOCABULARY.contains(&effort.as_str()) {
            return Err(format!(
                "rule 6: tool '{tool_id}' effort '{effort}' is outside the vocabulary {EFFORT_VOCABULARY:?}"
            ));
        }
    }
    Ok(efforts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn case_text(case: &Value) -> String {
        json!({"version": case.get("version").unwrap_or(&json!(1)), "tools": case["tools"]}).to_string()
    }

    #[test]
    fn embedded_registry_is_valid_and_lists_the_tools_in_order() {
        assert_eq!(
            REGISTRY.ids(),
            vec!["codex", "claude", "api", "copilot", "antigravity"]
        );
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
