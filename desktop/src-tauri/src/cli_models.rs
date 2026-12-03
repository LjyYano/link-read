//! CLI model discovery from local caches or the CLI's model listing interface.
use std::{
    collections::HashSet,
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdout, Command},
};

use crate::types::Provider;

const MAX_CACHE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CONFIG_BYTES: u64 = 256 * 1024;
const MAX_LIVE_CATALOG_BYTES: usize = 1024 * 1024;
const LIVE_CATALOG_TIMEOUT: Duration = Duration::from_secs(12);

pub const CODEX_EFFORTS: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
pub const CLAUDE_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliModelOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliModelCatalog {
    pub models: Vec<CliModelOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    pub supported_efforts: Vec<String>,
    pub source: &'static str,
}

pub fn valid_cli_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 256
        && !model.starts_with('-')
        && !model.chars().any(char::is_control)
}

pub fn valid_reasoning_effort(provider: &Provider, effort: &str) -> bool {
    if provider.is_api() {
        return effort.is_empty();
    }
    provider
        .spec()
        .efforts
        .iter()
        .any(|supported| supported == effort)
}

fn read_bounded_utf8(path: &Path, limit: u64) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > limit {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn clean_label(value: &str, max_chars: usize) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    Some(trimmed.chars().take(max_chars).collect())
}

fn parse_toml_string_literal(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let quote = trimmed.as_bytes().first().copied()?;
    if quote != b'"' && quote != b'\'' {
        return None;
    }
    let rest = &trimmed[1..];
    let end = rest.find(quote as char)?;
    let value = &rest[..end];
    if value.chars().any(char::is_control) {
        return None;
    }
    Some(value.to_owned())
}

fn parse_codex_config(text: &str) -> (Option<String>, Option<String>) {
    let mut model = None;
    let mut effort = None;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') {
            break;
        }
        let Some((key, rhs)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key == "model" && model.is_none() {
            if let Some(value) = parse_toml_string_literal(rhs) {
                if valid_cli_model(&value) {
                    model = Some(value);
                }
            }
        } else if key == "model_reasoning_effort" && effort.is_none() {
            if let Some(value) = parse_toml_string_literal(rhs) {
                let normalized = value.to_ascii_lowercase();
                if CODEX_EFFORTS.contains(&normalized.as_str()) {
                    effort = Some(normalized);
                }
            }
        }
    }
    (model, effort)
}

fn codex_home_dir() -> Option<PathBuf> {
    if let Some(custom) = env::var_os("CODEX_HOME") {
        let path = PathBuf::from(custom);
        if path.is_absolute() {
            return Some(path);
        }
    }
    home_dir().map(|home| home.join(".codex"))
}

use crate::platform::home_dir;

fn claude_config_dir() -> Option<PathBuf> {
    if let Some(custom) = env::var_os("CLAUDE_CONFIG_DIR") {
        let path = PathBuf::from(custom);
        if path.is_absolute() {
            return Some(path);
        }
    }
    home_dir().map(|home| home.join(".claude"))
}

fn non_empty_string(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
}

pub fn claude_auth_available_in(
    config_dir: Option<&Path>,
    env_api_key: Option<&str>,
    env_auth_token: Option<&str>,
) -> bool {
    if env_api_key.is_some_and(|v| !v.trim().is_empty())
        || env_auth_token.is_some_and(|v| !v.trim().is_empty())
    {
        return true;
    }
    let Some(text) =
        config_dir.and_then(|dir| read_bounded_utf8(&dir.join("settings.json"), MAX_CACHE_BYTES))
    else {
        return false;
    };
    let Ok(root) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    if non_empty_string(root.get("apiKeyHelper")) {
        return true;
    }
    root.get("env").and_then(Value::as_object).is_some_and(|env_map| {
        non_empty_string(env_map.get("ANTHROPIC_API_KEY"))
            || non_empty_string(env_map.get("ANTHROPIC_AUTH_TOKEN"))
    })
}

pub fn claude_auth_available() -> bool {
    let dir = claude_config_dir();
    let api_key = env::var("ANTHROPIC_API_KEY").ok();
    let auth_token = env::var("ANTHROPIC_AUTH_TOKEN").ok();
    claude_auth_available_in(dir.as_deref(), api_key.as_deref(), auth_token.as_deref())
}

fn builtin_codex_models() -> Vec<CliModelOption> {
    let standard = |efforts: &[&str]| -> Vec<String> { efforts.iter().map(|e| (*e).to_owned()).collect() };
    vec![
        CliModelOption {
            id: "gpt-5.4".into(),
            label: "GPT-5.4".into(),
            efforts: standard(&["low", "medium", "high", "xhigh"]),
            default_effort: Some("medium".into()),
            description: None,
        },
        CliModelOption {
            id: "gpt-5.3-codex".into(),
            label: "GPT-5.3-Codex".into(),
            efforts: standard(&["low", "medium", "high", "xhigh"]),
            default_effort: Some("medium".into()),
            description: None,
        },
        CliModelOption {
            id: "gpt-5.2-codex".into(),
            label: "GPT-5.2-Codex".into(),
            efforts: standard(&["low", "medium", "high", "xhigh"]),
            default_effort: Some("medium".into()),
            description: None,
        },
        CliModelOption {
            id: "gpt-5.1-codex".into(),
            label: "GPT-5.1-Codex".into(),
            efforts: standard(&["low", "medium", "high"]),
            default_effort: Some("medium".into()),
            description: None,
        },
        CliModelOption {
            id: "gpt-5.1-codex-mini".into(),
            label: "GPT-5.1-Codex-Mini".into(),
            efforts: standard(&["low", "medium", "high"]),
            default_effort: Some("medium".into()),
            description: None,
        },
        CliModelOption {
            id: "o3".into(),
            label: "o3".into(),
            efforts: standard(&["low", "medium", "high"]),
            default_effort: Some("medium".into()),
            description: None,
        },
        CliModelOption {
            id: "o4-mini".into(),
            label: "o4-mini".into(),
            efforts: standard(&["low", "medium", "high"]),
            default_effort: Some("medium".into()),
            description: None,
        },
    ]
}

fn builtin_claude_models() -> Vec<CliModelOption> {
    let standard = |efforts: &[&str]| -> Vec<String> { efforts.iter().map(|e| (*e).to_owned()).collect() };
    vec![
        CliModelOption {
            id: "sonnet".into(),
            label: "Claude Sonnet".into(),
            efforts: standard(CLAUDE_EFFORTS),
            default_effort: Some("medium".into()),
            description: None,
        },
        CliModelOption {
            id: "opus".into(),
            label: "Claude Opus".into(),
            efforts: standard(CLAUDE_EFFORTS),
            default_effort: Some("high".into()),
            description: None,
        },
        CliModelOption {
            id: "haiku".into(),
            label: "Claude Haiku".into(),
            efforts: standard(&["low", "medium", "high"]),
            default_effort: Some("medium".into()),
            description: None,
        },
        CliModelOption {
            id: "claude-sonnet-4-6".into(),
            label: "Claude Sonnet 4.6".into(),
            efforts: standard(CLAUDE_EFFORTS),
            default_effort: Some("medium".into()),
            description: None,
        },
        CliModelOption {
            id: "claude-opus-4-6".into(),
            label: "Claude Opus 4.6".into(),
            efforts: standard(CLAUDE_EFFORTS),
            default_effort: Some("high".into()),
            description: None,
        },
        CliModelOption {
            id: "claude-haiku-4-5".into(),
            label: "Claude Haiku 4.5".into(),
            efforts: standard(&["low", "medium", "high"]),
            default_effort: Some("medium".into()),
            description: None,
        },
    ]
}

fn parse_codex_cache(text: &str) -> Vec<CliModelOption> {
    let Ok(root) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(items) = root.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut ranked: Vec<(i64, usize, CliModelOption)> = Vec::new();
    let mut seen = HashSet::new();
    for (index, item) in items.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        if obj.get("visibility").and_then(Value::as_str) == Some("hide") {
            continue;
        }
        let Some(slug) = obj.get("slug").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if !valid_cli_model(slug) || !seen.insert(slug.to_owned()) {
            continue;
        }
        let label = obj
            .get("display_name")
            .and_then(Value::as_str)
            .and_then(|v| clean_label(v, 128))
            .unwrap_or_else(|| slug.to_owned());
        let mut efforts = Vec::new();
        if let Some(levels) = obj.get("supported_reasoning_levels").and_then(Value::as_array) {
            for level in levels {
                let raw = level
                    .as_str()
                    .or_else(|| level.get("effort").and_then(Value::as_str));
                if let Some(effort) = raw.map(|v| v.trim().to_ascii_lowercase()) {
                    if CODEX_EFFORTS.contains(&effort.as_str()) && !efforts.contains(&effort) {
                        efforts.push(effort);
                    }
                }
            }
        }
        if efforts.is_empty() {
            efforts = vec!["low".into(), "medium".into(), "high".into()];
        }
        let default_effort = obj
            .get("default_reasoning_level")
            .and_then(Value::as_str)
            .map(|v| v.trim().to_ascii_lowercase())
            .filter(|v| efforts.contains(v));
        let description = obj
            .get("description")
            .and_then(Value::as_str)
            .and_then(|v| clean_label(v, 240));
        let priority = obj
            .get("priority")
            .and_then(Value::as_i64)
            .unwrap_or(i64::MAX);
        ranked.push((
            priority,
            index,
            CliModelOption {
                id: slug.to_owned(),
                label,
                efforts,
                default_effort,
                description,
            },
        ));
    }
    ranked.sort_by_key(|(priority, index, _)| (*priority, *index));
    ranked.into_iter().map(|(_, _, option)| option).collect()
}

fn union_efforts(models: &[CliModelOption], allowed: &[&str], fallback: &[&str]) -> Vec<String> {
    let mut present = HashSet::new();
    for model in models {
        for effort in &model.efforts {
            present.insert(effort.as_str());
        }
    }
    let ordered: Vec<String> = allowed
        .iter()
        .filter(|effort| present.contains(**effort))
        .map(|effort| (*effort).to_owned())
        .collect();
    if ordered.is_empty() {
        fallback.iter().map(|e| (*e).to_owned()).collect()
    } else {
        ordered
    }
}

pub fn discover_codex_models_in(codex_home: Option<&Path>) -> CliModelCatalog {
    let (default_model, default_effort) = codex_home
        .and_then(|dir| read_bounded_utf8(&dir.join("config.toml"), MAX_CONFIG_BYTES))
        .map(|text| parse_codex_config(&text))
        .unwrap_or((None, None));
    let cached = codex_home
        .and_then(|dir| read_bounded_utf8(&dir.join("models_cache.json"), MAX_CACHE_BYTES))
        .map(|text| parse_codex_cache(&text))
        .unwrap_or_default();
    let (models, source) = if !cached.is_empty() {
        (cached, "cache")
    } else {
        (builtin_codex_models(), "builtin")
    };
    let supported_efforts = union_efforts(&models, CODEX_EFFORTS, &["low", "medium", "high", "xhigh"]);
    CliModelCatalog {
        models,
        default_model,
        default_effort,
        supported_efforts,
        source,
    }
}

fn parse_claude_additional_models(text: &str) -> Vec<CliModelOption> {
    let Ok(root) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(items) = root
        .get("additionalModelOptionsCache")
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut results = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(id) = obj.get("value").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if !valid_cli_model(id) || !seen.insert(id.to_owned()) {
            continue;
        }
        let label = obj
            .get("label")
            .and_then(Value::as_str)
            .and_then(|v| clean_label(v, 128))
            .unwrap_or_else(|| id.to_owned());
        let description = obj
            .get("description")
            .and_then(Value::as_str)
            .and_then(|v| clean_label(v, 240));
        results.push(CliModelOption {
            id: id.to_owned(),
            label,
            efforts: CLAUDE_EFFORTS.iter().map(|e| (*e).to_owned()).collect(),
            default_effort: Some("high".into()),
            description,
        });
    }
    results
}

fn configured_claude_models(
    setting: &impl Fn(&str) -> Option<String>,
) -> (Option<String>, Vec<CliModelOption>) {
    let option = |model: String, name: Option<String>| {
        let id = model.trim();
        valid_cli_model(id).then(|| CliModelOption {
            id: id.to_owned(),
            label: name
                .as_deref()
                .and_then(|value| clean_label(value, 128))
                .unwrap_or_else(|| id.to_owned()),
            efforts: CLAUDE_EFFORTS.iter().map(|effort| (*effort).to_owned()).collect(),
            default_effort: Some("high".into()),
            description: None,
        })
    };
    let mut models: Vec<_> = [
        ("ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME"),
        ("ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"),
        ("ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"),
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME"),
    ]
    .into_iter()
    .filter_map(|(model, name)| option(setting(model)?, setting(name)))
    .collect();
    let default_model = setting("ANTHROPIC_MODEL")
        .and_then(|value| option(value, None))
        .map(|mut model| {
            if let Some(named) = models.iter().find(|entry| entry.id == model.id) {
                model.label = named.label.clone();
            }
            let id = model.id.clone();
            models.insert(0, model);
            id
        });
    (default_model, models)
}

fn discover_claude_models_in(
    home: Option<&Path>,
    config_dir: Option<&Path>,
    launch_env: impl Fn(&str) -> Option<String>,
) -> CliModelCatalog {
    // The bare-mode adapter inherits process variables and only imports settings.json env
    // when the launch environment did not supply an API key or auth token.
    let launch_has_auth = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]
        .into_iter()
        .any(|key| launch_env(key).is_some_and(|value| !value.is_empty()));
    let settings = if launch_has_auth {
        None
    } else {
        config_dir
            .and_then(|dir| read_bounded_utf8(&dir.join("settings.json"), MAX_CACHE_BYTES))
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    };
    let file_env = settings.as_ref().and_then(|root| root.get("env"));
    let setting = |key: &str| {
        launch_env(key)
            .or_else(|| file_env?.get(key)?.as_str().map(str::to_owned))
            .filter(|value| !value.trim().is_empty() && !value.chars().any(char::is_control))
    };
    let custom_endpoint = setting("ANTHROPIC_BASE_URL").is_some_and(|base| {
        !url::Url::parse(base.trim()).is_ok_and(|url| url.host_str() == Some("api.anthropic.com"))
    });
    let (default_model, mut models) = configured_claude_models(&setting);
    let mut source = "cache";
    if !custom_endpoint {
        let cached = home
            .and_then(|dir| read_bounded_utf8(&dir.join(".claude.json"), MAX_CACHE_BYTES))
            .map(|text| parse_claude_additional_models(&text))
            .unwrap_or_default();
        if models.is_empty() && cached.is_empty() {
            source = "builtin";
        }
        models.extend(cached);
        models.extend(builtin_claude_models());
    }
    let mut seen = HashSet::new();
    models.retain(|item| seen.insert(item.id.clone()));
    let supported_efforts = union_efforts(&models, CLAUDE_EFFORTS, CLAUDE_EFFORTS);
    CliModelCatalog {
        models,
        default_model,
        default_effort: None,
        supported_efforts,
        source,
    }
}

fn catalog_option(id: &str, label: &str) -> Option<CliModelOption> {
    let id = id.trim();
    if !valid_cli_model(id)
        || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/+-".contains(&b))
    {
        return None;
    }
    Some(CliModelOption {
        id: id.to_owned(),
        label: clean_label(label, 120).unwrap_or_else(|| id.to_owned()),
        efforts: Vec::new(),
        default_effort: None,
        description: None,
    })
}

fn antigravity_options(output: &str) -> Vec<CliModelOption> {
    output
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            let (id, label) = line.split_once('\t').or_else(|| line.split_once("  "))?;
            catalog_option(id, label)
        })
        .collect()
}

fn copilot_options(result: &Value, efforts: &[String]) -> Option<Vec<CliModelOption>> {
    let models = result.get("models")?.as_array()?;
    Some(models.iter().filter_map(|model| {
        let id = model.get("id")?.as_str()?;
        let name = model.get("name").and_then(Value::as_str).unwrap_or(id);
        let mut option = catalog_option(id, name)?;
        if let Some(values) = model.get("supportedReasoningEfforts").and_then(Value::as_array) {
            option.efforts = values.iter().filter_map(Value::as_str)
                .filter(|value| efforts.iter().any(|effort| effort == value))
                .map(str::to_owned)
                .collect();
        }
        option.default_effort = model.get("defaultReasoningEffort").and_then(Value::as_str)
            .filter(|value| option.efforts.iter().any(|effort| effort == value))
            .map(str::to_owned);
        Some(option)
    }).collect())
}

async fn copilot_catalog_reply(stdout: ChildStdout) -> Option<Value> {
    let mut stdout = BufReader::new(stdout);
    for _ in 0..8 {
        let mut header = Vec::new();
        while !header.ends_with(b"\r\n\r\n") {
            if header.len() == 1024 {
                return None;
            }
            header.push(stdout.read_u8().await.ok()?);
        }
        let header = std::str::from_utf8(&header).ok()?;
        let size: usize = header.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length").then_some(value.trim())
        })?.parse().ok()?;
        if size > MAX_LIVE_CATALOG_BYTES {
            return None;
        }
        let mut body = vec![0; size];
        stdout.read_exact(&mut body).await.ok()?;
        let reply: Value = serde_json::from_slice(&body).ok()?;
        if reply.get("id").and_then(Value::as_u64) == Some(1) {
            return reply.get("result").cloned();
        }
    }
    None
}

async fn query_live_models(provider: &Provider, executable: &Path) -> Option<Vec<CliModelOption>> {
    let working_dir = tempfile::tempdir().ok()?;
    let is_copilot = provider.id() == "copilot";
    let mut command = Command::new(executable);
    command.current_dir(working_dir.path()).env_clear()
        .stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    for key in [
        "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
        "XDG_STATE_HOME", "XDG_CACHE_HOME", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
        "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
        "https_proxy", "http_proxy", "all_proxy", "no_proxy",
    ] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    #[cfg(windows)]
    for key in [
        "SystemRoot",
        "WINDIR",
        "ComSpec",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "PATHEXT",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
    ] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    command.env("PATH", env::join_paths(crate::command_paths()).ok()?);
    if is_copilot {
        command.args(["--headless", "--stdio", "--no-auto-update"])
            .env("COPILOT_DISABLE_LOGIN_SHELL_ENV", "1")
            .stdin(Stdio::piped());
        for key in [
            "COPILOT_HOME", "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN",
            "GH_HOST", "GITHUB_HOST", "GH_CONFIG_DIR", "COPILOT_PROVIDERS_CONFIG",
        ] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
    } else {
        command.arg("models").stdin(Stdio::null());
    }
    let (mut child, handle) = crate::platform::spawn_grouped(&mut command).ok()?;
    let mut group = crate::QueryProcessGroup::new(handle);
    let stdout = child.stdout.take()?;
    if is_copilot {
        let mut stdin = child.stdin.take()?;
        let request = br#"{"jsonrpc":"2.0","id":1,"method":"models.list","params":{}}"#;
        let header = format!("Content-Length: {}\r\n\r\n", request.len());
        stdin.write_all(header.as_bytes()).await.ok()?;
        stdin.write_all(request).await.ok()?;
        stdin.flush().await.ok()?;
        let result = copilot_catalog_reply(stdout).await?;
        copilot_options(&result, &provider.spec().efforts)
    } else {
        let mut bytes = Vec::new();
        stdout.take((MAX_LIVE_CATALOG_BYTES + 1) as u64).read_to_end(&mut bytes).await.ok()?;
        if bytes.len() > MAX_LIVE_CATALOG_BYTES || !child.wait().await.ok()?.success() {
            return None;
        }
        group.disarm();
        Some(antigravity_options(std::str::from_utf8(&bytes).ok()?))
    }
}

fn cli_catalog(provider: &Provider, mut models: Vec<CliModelOption>) -> CliModelCatalog {
    let mut ids = HashSet::new();
    models.retain(|model| ids.insert(model.id.clone()));
    CliModelCatalog {
        source: if models.is_empty() { "builtin" } else { "cli" },
        models,
        default_model: None,
        default_effort: None,
        supported_efforts: provider.spec().efforts.clone(),
    }
}

pub async fn list_live_models(provider: &Provider, executable: &str) -> CliModelCatalog {
    let executable = executable.trim();
    if crate::environment::valid_custom_path(executable) {
        if let Some(path) = crate::tool_path(provider, executable) {
            let models = tokio::time::timeout(LIVE_CATALOG_TIMEOUT, query_live_models(provider, &path))
                .await
                .ok()
                .flatten()
                .unwrap_or_default();
            return cli_catalog(provider, models);
        }
    }
    cli_catalog(provider, Vec::new())
}

pub fn list_local_models(provider: &Provider) -> CliModelCatalog {
    match provider.id() {
        "codex" => {
            let dir = codex_home_dir();
            discover_codex_models_in(dir.as_deref())
        }
        "claude" => {
            let home = home_dir();
            let config = claude_config_dir();
            discover_claude_models_in(home.as_deref(), config.as_deref(), |key| env::var(key).ok())
        }
        _ => cli_catalog(provider, Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[cfg(unix)]
    fn fixture_cli(dir: &Path, script: &str) -> PathBuf {
        let path = dir.join("fixture-cli");
        fs::write(&path, format!("#!/bin/sh\nset -eu\n{script}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_live_catalog_uses_the_selected_executable() {
        let dir = tempfile::tempdir().unwrap();
        let script = r#"
            test "$#" -eq 1
            test "$1" = models
            printf 'gemini-example\tGemini Example\nother-example  Other Example\nno-separator\n--bad\tRejected\ngemini-example\tDuplicate\n'
        "#;
        let cli = fixture_cli(dir.path(), script);
        let provider = Provider::parse("antigravity").unwrap();
        let catalog = tauri::async_runtime::block_on(list_live_models(&provider, cli.to_str().unwrap()));
        assert_eq!(catalog.source, "cli");
        assert_eq!(catalog.models.len(), 2);
        assert_eq!(catalog.models[0].id, "gemini-example");
        assert_eq!(catalog.models[0].label, "Gemini Example");
    }

    #[cfg(unix)]
    #[test]
    fn copilot_live_catalog_sends_only_the_models_rpc() {
        let dir = tempfile::tempdir().unwrap();
        let body = r#"{"jsonrpc":"2.0","id":1,"result":{"models":[{"id":"copilot-example","name":"Copilot Example","supportedReasoningEfforts":["high","invalid"],"defaultReasoningEffort":"high"}]}}"#;
        let script = format!(r#"
            test "$*" = "--headless --stdio --no-auto-update"
            IFS= read -r header
            IFS= read -r separator
            size=$(printf '%s' "$header" | tr -cd '0-9')
            request=$(dd bs=1 count="$size" 2>/dev/null)
            test "$request" = '{{"jsonrpc":"2.0","id":1,"method":"models.list","params":{{}}}}'
            printf 'Content-Length: %d\r\n\r\n%s' {} '{}'
        "#, body.len(), body);
        let cli = fixture_cli(dir.path(), &script);
        let provider = Provider::parse("copilot").unwrap();
        let catalog = tauri::async_runtime::block_on(list_live_models(&provider, cli.to_str().unwrap()));
        assert_eq!(catalog.source, "cli");
        assert_eq!(catalog.models.len(), 1);
        assert_eq!(catalog.models[0].id, "copilot-example");
        assert_eq!(catalog.models[0].label, "Copilot Example");
        assert_eq!(catalog.models[0].efforts, vec!["high"]);
        assert_eq!(catalog.models[0].default_effort.as_deref(), Some("high"));

        let missing = dir.path().join("missing");
        let fallback = tauri::async_runtime::block_on(list_live_models(&provider, missing.to_str().unwrap()));
        assert_eq!(fallback.source, "builtin");
        assert!(fallback.models.is_empty());
    }

    #[test]
    fn codex_discovery_reads_cache_and_config_and_filters_hidden_models() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("config.toml"),
            "# comment\nmodel = \"gpt-6.2-sol\"\nmodel_reasoning_effort = \"xhigh\"\n\n[tui]\nmodel = \"ignored\"\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("models_cache.json"),
            serde_json::json!({
                "models": [
                    {
                        "slug": "gpt-6-luna",
                        "display_name": "GPT-6-Luna",
                        "priority": 2,
                        "visibility": "list",
                        "default_reasoning_level": "medium",
                        "supported_reasoning_levels": [
                            {"effort": "low"}, {"effort": "medium"}, {"effort": "high"}
                        ]
                    },
                    {
                        "slug": "hidden-model",
                        "display_name": "Hidden",
                        "priority": 0,
                        "visibility": "hide",
                        "supported_reasoning_levels": [{"effort": "low"}]
                    },
                    {
                        "slug": "-bad-flag",
                        "display_name": "Bad",
                        "priority": 0,
                        "visibility": "list"
                    },
                    {
                        "slug": "gpt-6.2-sol",
                        "display_name": "GPT-6.2-Sol",
                        "priority": 1,
                        "visibility": "list",
                        "default_reasoning_level": "low",
                        "supported_reasoning_levels": [
                            {"effort": "low"}, {"effort": "medium"}, {"effort": "high"}, {"effort": "xhigh"}
                        ]
                    }
                ]
            })
            .to_string(),
        )
        .unwrap();
        let catalog = discover_codex_models_in(Some(dir.path()));
        assert_eq!(catalog.source, "cache");
        assert_eq!(catalog.default_model.as_deref(), Some("gpt-6.2-sol"));
        assert_eq!(catalog.default_effort.as_deref(), Some("xhigh"));
        let ids: Vec<_> = catalog.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["gpt-6.2-sol", "gpt-6-luna"]);
        assert_eq!(catalog.supported_efforts, vec!["low", "medium", "high", "xhigh"]);
    }

    #[test]
    fn codex_discovery_falls_back_to_builtin_when_cache_missing() {
        let dir = tempfile::tempdir().unwrap();
        let catalog = discover_codex_models_in(Some(dir.path()));
        assert_eq!(catalog.source, "builtin");
        assert!(!catalog.models.is_empty());
        assert!(catalog.models.iter().any(|m| m.id == "gpt-5.4"));
    }

    #[test]
    fn claude_discovery_only_lists_models_configured_for_the_gateway() {
        let dir = tempfile::tempdir().unwrap();
        let claude_dir = dir.path().join(".claude");
        fs::create_dir_all(&claude_dir).unwrap();
        fs::write(
            claude_dir.join("settings.json"),
            serde_json::json!({
                "env": {
                    "ANTHROPIC_AUTH_TOKEN": "cc-switch-token",
                    "ANTHROPIC_BASE_URL": "https://open.bigmodel.cn/api/anthropic",
                    "ANTHROPIC_MODEL": "glm-5.4[1m]",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL": "glm-5.4[1m]",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME": "glm-5.4",
                    "ANTHROPIC_DEFAULT_SONNET_MODEL": "glm-5.3-flash[1m]",
                    "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME": "glm-5.3-flash"
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.path().join(".claude.json"),
            serde_json::json!({
                "additionalModelOptionsCache": [
                    {"value": "claude-fable-5-2[1m]", "label": "Fable", "description": "Fable 5.2"},
                    {"value": "--injected", "label": "Bad"}
                ]
            })
            .to_string(),
        )
        .unwrap();
        let catalog = discover_claude_models_in(Some(dir.path()), Some(&claude_dir), |_| None);
        assert_eq!(catalog.source, "cache");
        assert_eq!(catalog.default_model.as_deref(), Some("glm-5.4[1m]"));
        assert_eq!(catalog.models.len(), 2);
        assert_eq!(catalog.models[0].id, "glm-5.4[1m]");
        assert_eq!(catalog.models[0].label, "glm-5.4");
        assert_eq!(catalog.models[1].id, "glm-5.3-flash[1m]");
        assert_eq!(catalog.models[1].label, "glm-5.3-flash");
    }

    #[test]
    fn claude_discovery_keeps_builtin_and_cached_models_for_anthropic() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(".claude.json"),
            r#"{"additionalModelOptionsCache":[{"value":"claude-fable-5-2[1m]","label":"Fable"},{"value":"--injected","label":"Bad"}]}"#,
        )
        .unwrap();
        let catalog = discover_claude_models_in(Some(dir.path()), None, |key| {
            (key == "ANTHROPIC_BASE_URL").then(|| "https://api.anthropic.com".to_owned())
        });
        assert_eq!(catalog.models[0].id, "claude-fable-5-2[1m]");
        assert!(catalog.models.iter().any(|model| model.id == "sonnet"));
        assert!(!catalog.models.iter().any(|model| model.id == "--injected"));
    }

    #[test]
    fn claude_discovery_does_not_mix_file_settings_into_launch_credentials() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("settings.json"),
            r#"{"env":{"ANTHROPIC_BASE_URL":"https://file.example","ANTHROPIC_DEFAULT_OPUS_MODEL":"file-model"}}"#,
        )
        .unwrap();
        let catalog = discover_claude_models_in(None, Some(dir.path()), |key| {
            match key {
                "ANTHROPIC_BASE_URL" => Some("https://launch.example".to_owned()),
                "ANTHROPIC_AUTH_TOKEN" => Some("fixture-token".to_owned()),
                _ => None,
            }
        });
        assert!(catalog.models.is_empty());
        assert!(catalog.default_model.is_none());
    }

    #[test]
    fn claude_auth_detects_env_and_settings_json_api_credentials() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!claude_auth_available_in(Some(dir.path()), None, None));
        assert!(claude_auth_available_in(Some(dir.path()), Some("sk-ant-test"), None));
        assert!(claude_auth_available_in(Some(dir.path()), None, Some("auth-token")));

        fs::write(
            dir.path().join("settings.json"),
            serde_json::json!({"env": {"ANTHROPIC_BASE_URL": "https://example.com"}}).to_string(),
        )
        .unwrap();
        assert!(!claude_auth_available_in(Some(dir.path()), None, None));

        fs::write(
            dir.path().join("settings.json"),
            serde_json::json!({"env": {"ANTHROPIC_AUTH_TOKEN": "cc-switch-token"}}).to_string(),
        )
        .unwrap();
        assert!(claude_auth_available_in(Some(dir.path()), None, None));

        fs::write(
            dir.path().join("settings.json"),
            serde_json::json!({"apiKeyHelper": "/usr/local/bin/get-key"}).to_string(),
        )
        .unwrap();
        assert!(claude_auth_available_in(Some(dir.path()), None, None));
    }

    #[test]
    fn model_and_effort_validators_reject_flags_and_unknown_efforts() {
        assert!(valid_cli_model("gpt-6.2-sol"));
        assert!(valid_cli_model("claude-fable-5-2[1m]"));
        assert!(!valid_cli_model(""));
        assert!(!valid_cli_model("--model"));
        assert!(!valid_cli_model("bad\nmodel"));
        assert!(valid_reasoning_effort(&Provider::parse("codex").unwrap(), "xhigh"));
        assert!(valid_reasoning_effort(&Provider::parse("codex").unwrap(), "ultra"));
        assert!(valid_reasoning_effort(&Provider::parse("claude").unwrap(), "xhigh"));
        assert!(valid_reasoning_effort(&Provider::parse("claude").unwrap(), "max"));
        assert!(!valid_reasoning_effort(&Provider::parse("claude").unwrap(), "ultra"));
        assert!(!valid_reasoning_effort(&Provider::parse("codex").unwrap(), "extreme"));
        let api = Provider::parse("api").unwrap();
        let codex = Provider::parse("codex").unwrap();
        let claude = Provider::parse("claude").unwrap();
        assert!(valid_reasoning_effort(&api, ""));
        assert!(!valid_reasoning_effort(&api, "low"));
        assert!(valid_reasoning_effort(&codex, "ultra"));
        assert!(!valid_reasoning_effort(&claude, "ultra"));
        assert_eq!(list_local_models(&api).source, "builtin");
    }
}
