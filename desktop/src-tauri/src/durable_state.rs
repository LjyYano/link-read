//! Private, bounded state. No credentials, arbitrary paths or remote content.
use crate::platform::{
    create_private_dir, directory_sync_unsupported, is_reparse_metadata, is_symlink_or_reparse,
    lock_file, open_regular_read, replace_file, set_private_file_permissions, sync_directory,
};
use crate::tools::{Registry, ToolKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    thread,
    time::UNIX_EPOCH,
};

type Result<T> = std::result::Result<T, String>;
const JOURNAL_LIMIT: usize = 1024 * 1024;
const POSITION_LIMIT: usize = 256 * 1024;
const POSITION_INDEX_NAME: &str = ".reading-positions-index.json";
const POSITION_INDEX_VERSION: u8 = 1;
const POSITION_INDEX_LIMIT: usize = 4 * 1024 * 1024;
const POSITION_INDEX_MAX_ENTRIES: usize = 4096;
const PREFERENCES_LIMIT: usize = 64 * 1024;
const REMOVED_AI_TOOLS: &[&str] = &["opencode", "gemini", "qwen"];
const TABS: &[&str] = &["summary", "mindmap", "transcript", "keywords", "highlights", "shownotes"];
const LANES: &[&str] = &[
    "extract", "audio", "upload", "asr", "analysis", "polish", "publication", "translation", "render",
];

enum ReadError {
    Corrupt(String),
    Other(String),
}

impl ReadError {
    fn into_message(self) -> String {
        match self {
            Self::Corrupt(msg) | Self::Other(msg) => msg,
        }
    }
}

fn fields(value: &Value, allowed: &[&str], required: &[&str]) -> bool {
    value.as_object().is_some_and(|o| {
        o.keys().all(|k| allowed.contains(&k.as_str()))
            && required.iter().all(|k| o.contains_key(*k))
    })
}
fn text(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|s| s.len() <= max && !s.contains('\0'))
}
fn optional_text(value: &Value, max: usize) -> bool {
    value.is_null() || text(value, max)
}
fn integer(value: &Value, max: u64) -> bool {
    value.as_u64().is_some_and(|v| v <= max)
}
fn number(value: &Value, min: f64, max: f64) -> bool {
    value.as_f64().is_some_and(|v| v.is_finite() && v >= min && v <= max)
}
/// "system", or a language code the frontend may register; an unknown one shows English menus.
fn language_code(value: &Value) -> bool {
    value == "system"
        || value
            .as_str()
            .is_some_and(|code| (2..=35).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

fn choice(value: &Value, choices: &[&str]) -> bool {
    value.as_str().is_some_and(|v| choices.contains(&v))
}
fn hash_id(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64 && s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}
fn optional_int(value: &Value) -> bool {
    value.is_null() || integer(value, 1_000_000_000_000_000)
}
fn endpoint(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() <= 8192 && (s.is_empty() || super::validated_api_base_url(s).is_ok()))
}

fn metadata(value: &Value) -> bool {
    fields(
        value,
        &["title", "platform", "sourceUrl", "author", "publishedAt", "durationMs", "thumbnailUrl"],
        &[],
    ) && optional_text(&value["title"], 8000)
        && (value["platform"].is_null()
            || choice(&value["platform"], &["local", "bilibili", "youtube", "apple_podcasts"]))
        && optional_text(&value["sourceUrl"], 32768)
        && optional_text(&value["author"], 8000)
        && optional_text(&value["publishedAt"], 512)
        && optional_text(&value["thumbnailUrl"], 8192)
        && optional_int(&value["durationMs"])
}
fn failure(value: &Value) -> bool {
    fields(
        value,
        &["message", "code", "stage", "retryable", "action"],
        &["message", "code", "retryable", "action"],
    ) && text(&value["message"], 8000)
        && text(&value["code"], 128)
        && optional_text(&value["stage"], 128)
        && value["retryable"].is_boolean()
        && choice(&value["action"], &["retry", "settings", "setup", "source", "details"])
}
fn activity(value: &Value) -> bool {
    if !fields(
        value,
        &["startedAt", "lastEventAt", "lanes", "history"],
        &["startedAt", "lastEventAt", "lanes", "history"],
    ) || !integer(&value["startedAt"], 1_000_000_000_000_000)
        || !integer(&value["lastEventAt"], 1_000_000_000_000_000)
    {
        return false;
    }
    let Some(lanes) = value["lanes"].as_object() else { return false };
    if !lanes.iter().all(|(key, lane)| {
        LANES.contains(&key.as_str())
            && fields(
                lane,
                &["label", "message", "state", "startedAt", "updatedAt", "completed", "total"],
                &["label", "message", "state", "startedAt", "updatedAt"],
            )
            && text(&lane["label"], 400)
            && text(&lane["message"], 8000)
            && choice(&lane["state"], &["running", "complete"])
            && integer(&lane["startedAt"], 1_000_000_000_000_000)
            && integer(&lane["updatedAt"], 1_000_000_000_000_000)
            && optional_int(&lane["completed"])
            && optional_int(&lane["total"])
    }) {
        return false;
    }
    value["history"].as_array().is_some_and(|lines| {
        lines.len() <= 12
            && lines.iter().all(|line| {
                fields(line, &["at", "stage", "message"], &["at", "stage", "message"])
                    && integer(&line["at"], 1_000_000_000_000_000)
                    && text(&line["stage"], 128)
                    && text(&line["message"], 8000)
            })
    })
}

pub fn validate_journal(value: &Value) -> Result<()> {
    validate_journal_in(&crate::tools::REGISTRY, value)
}

pub(crate) fn validate_journal_in(registry: &Registry, value: &Value) -> Result<()> {
    let invalid = || "The task journal format is invalid. The original file was kept".to_owned();
    if !fields(value, &["version", "tasks"], &["version", "tasks"]) || value["version"] != 1 {
        return Err(invalid());
    }
    let tasks = value["tasks"].as_array().ok_or_else(invalid)?;
    if tasks.len() > 50 {
        return Err("At most 50 unfinished tasks are kept. Remove unneeded records first".into());
    }
    let mut ids = HashSet::new();
    for task in tasks {
        if !fields(
            task,
            &[
                "id", "createdAt", "updatedAt", "status", "input", "settings", "metadata",
                "progress", "previewId", "failure",
            ],
            &["id", "createdAt", "updatedAt", "status", "input", "settings", "metadata", "progress"],
        ) {
            return Err(invalid());
        }
        let id = task["id"].as_str().ok_or_else(invalid)?;
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            || !ids.insert(id)
            || !integer(&task["createdAt"], 1_000_000_000_000_000)
            || !integer(&task["updatedAt"], 1_000_000_000_000_000)
            || !choice(
                &task["status"],
                &["queued", "running", "cancelling", "error", "cancelled", "interrupted"],
            )
            || !metadata(&task["metadata"])
        {
            return Err(invalid());
        }
        let input = &task["input"];
        if !fields(
            input,
            &["source", "localFile", "sourceKey", "replaceRequested"],
            &["source", "localFile", "sourceKey", "replaceRequested"],
        ) || !text(&input["source"], 32768)
            || input["source"].as_str().is_none_or(|s| s.is_empty())
            || !input["localFile"].is_boolean()
            || !optional_text(&input["sourceKey"], 8192)
            || !input["replaceRequested"].is_boolean()
        {
            return Err(invalid());
        }
        let settings = &task["settings"];
        if !fields(
            settings,
            &["provider", "executable", "baseUrl", "model", "reasoningEffort", "asr", "pageLanguage"],
            &["provider", "executable", "baseUrl", "model", "asr"],
        ) || (settings.get("pageLanguage").is_some()
            && !choice(&settings["pageLanguage"], &["original", "zh-CN", "en"]))
            || (settings.get("reasoningEffort").is_some()
                && !choice(
                    &settings["reasoningEffort"],
                    &["", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
                ))
            || settings["provider"].as_str().is_none_or(|id| !registry.is_tool_id(id))
            || settings["executable"]
                .as_str()
                .is_none_or(|s| !super::environment::valid_custom_path(s))
            || !endpoint(&settings["baseUrl"])
            || !text(&settings["model"], 1024)
        {
            return Err(invalid());
        }
        let asr = &settings["asr"];
        if !fields(
            asr,
            &["enabled", "reuseToken", "baseUrl", "model", "maxMinutes", "chunkMinutes", "ffmpegPath"],
            &["enabled", "reuseToken", "baseUrl", "model", "maxMinutes", "chunkMinutes"],
        ) || !asr["enabled"].is_boolean()
            || !asr["reuseToken"].is_boolean()
            || !endpoint(&asr["baseUrl"])
            || !text(&asr["model"], 1024)
            || asr
                .get("ffmpegPath")
                .is_some_and(|v| v.as_str().is_none_or(|s| !super::environment::valid_custom_path(s)))
            || !integer(&asr["maxMinutes"], 720)
            || asr["maxMinutes"] == 0
            || ![json!(0), json!(5), json!(10), json!(15)].contains(&asr["chunkMinutes"])
        {
            return Err(invalid());
        }
        if let Some(progress) = task.get("progress") {
            if !fields(progress, &["step", "percent", "message", "activity"], &["step", "percent", "message"])
                || !integer(&progress["step"], 3)
                || !number(&progress["percent"], 0.0, 99.0)
                || !text(&progress["message"], 8000)
                || progress.get("activity").is_some_and(|v| !activity(v))
            {
                return Err(invalid());
            }
        }
        if task.get("previewId").is_some_and(|v| !hash_id(v))
            || task.get("failure").is_some_and(|v| !failure(v))
        {
            return Err(invalid());
        }
    }
    if serde_json::to_vec(value).map_err(|_| invalid())?.len() > JOURNAL_LIMIT {
        return Err("The task journal is too large. Remove unneeded tasks first".into());
    }
    Ok(())
}

fn signature(value: &Value) -> bool {
    let Some(s) = value.as_str().filter(|s| s.len() <= 64) else {
        return false;
    };
    let parts: Vec<_> = s.split('-').collect();
    parts.len() == 3
        && parts[0] == "p1"
        && parts[1].len() == 16
        && parts[1]
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        && !parts[2].is_empty()
        && parts[2].bytes().all(|c| c.is_ascii_digit())
}
fn anchor(value: &Value) -> bool {
    match value["kind"].as_str() {
        Some("top") => fields(value, &["kind"], &["kind"]),
        Some("block") => {
            fields(value, &["kind", "token", "occurrence"], &["kind", "token", "occurrence"])
                && signature(&value["token"])
                && integer(&value["occurrence"], 1_000_000)
        }
        Some("cue") => {
            fields(
                value,
                &["kind", "cue", "endCue", "token", "occurrence"],
                &["kind", "cue", "endCue", "token", "occurrence"],
            ) && signature(&value["token"])
                && integer(&value["occurrence"], 1_000_000)
                && integer(&value["cue"], 10_000_000)
                && integer(&value["endCue"], 10_000_000)
                && value["endCue"].as_u64() >= value["cue"].as_u64()
        }
        _ => false,
    }
}
fn node_path(value: &Value) -> bool {
    let Some(path) = value.as_str().filter(|s| s.len() <= 64) else {
        return false;
    };
    let parts: Vec<_> = path.split('.').collect();
    !parts.is_empty()
        && parts.len() <= 7
        && parts[0] == "0"
        && parts
            .iter()
            .skip(1)
            .all(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
}
pub fn validate_position(value: &Value) -> Result<()> {
    let invalid = || "The reading position format is invalid".to_owned();
    if !fields(
        value,
        &["version", "updatedAt", "activeTab", "tabs", "mindmap"],
        &["version", "updatedAt", "activeTab", "tabs", "mindmap"],
    ) || value["version"] != 1
        || !integer(&value["updatedAt"], 1_000_000_000_000_000)
        || !choice(&value["activeTab"], TABS)
    {
        return Err(invalid());
    }
    let tabs = value["tabs"].as_object().ok_or_else(invalid)?;
    if tabs.len() > 6
        || !tabs.iter().all(|(key, tab)| {
            TABS.contains(&key.as_str())
                && fields(tab, &["signature", "anchor", "offset", "ratio"], &["signature", "anchor", "offset", "ratio"])
                && signature(&tab["signature"])
                && anchor(&tab["anchor"])
                && number(&tab["offset"], -100_000.0, 100_000.0)
                && number(&tab["ratio"], 0.0, 1.0)
        })
    {
        return Err(invalid());
    }
    let map = &value["mindmap"];
    if !map.is_null() {
        if !fields(map, &["signature", "folded", "mode", "viewport"], &["signature", "folded", "mode", "viewport"])
            || !signature(&map["signature"])
            || !choice(&map["mode"], &["overview", "expanded", "custom"])
            || !map["folded"]
                .as_array()
                .is_some_and(|a| a.len() <= 2048 && a.iter().all(node_path))
        {
            return Err(invalid());
        }
        let v = &map["viewport"];
        if !v.is_null()
            && (!fields(v, &["engine", "cx", "cy", "scale"], &["engine", "cx", "cy", "scale"])
                || !choice(&v["engine"], &["markmap", "fallback"])
                || !number(&v["cx"], -10_000_000.0, 10_000_000.0)
                || !number(&v["cy"], -10_000_000.0, 10_000_000.0)
                || !number(&v["scale"], 0.02, 20.0))
        {
            return Err(invalid());
        }
    }
    if serde_json::to_vec(value).map_err(|_| invalid())?.len() > POSITION_LIMIT {
        return Err(invalid());
    }
    Ok(())
}

pub fn validate_preferences(value: &Value) -> Result<()> {
    validate_preferences_in(&crate::tools::REGISTRY, value)
}

pub(crate) fn validate_preferences_in(registry: &Registry, value: &Value) -> Result<()> {
    let invalid = || "The app preferences format is invalid".to_owned();
    let Some(obj) = value.as_object() else {
        return Err(invalid());
    };
    if obj.keys().any(|k| {
        k.to_ascii_lowercase().contains("token") || k.to_ascii_lowercase().contains("secret")
    }) {
        return Err(invalid());
    }
    if !fields(
        value,
        &["version", "preferences", "language", "theme", "reading", "updates"],
        &["version"],
    ) || value["version"] != 1
    {
        return Err(invalid());
    }
    if let Some(prefs) = obj.get("preferences") {
        if !prefs.is_null() {
            if !fields(
                prefs,
                &["provider", "paths", "cli", "api", "asr", "youtubeCookies"],
                &["provider", "paths", "api", "asr"],
            ) || prefs["provider"].as_str().is_none_or(|id| !registry.is_tool_id(id))
            {
                return Err(invalid());
            }
            let paths = &prefs["paths"];
            let Some(paths_obj) = paths.as_object() else {
                return Err(invalid());
            };
            for (key, value) in paths_obj {
                if !registry.get(key).is_some_and(|tool| tool.kind == ToolKind::Cli)
                    || !text(value, 4096)
                {
                    return Err(invalid());
                }
            }
            for required in ["codex", "claude"] {
                if !paths_obj.contains_key(required) {
                    return Err(invalid());
                }
            }
            if let Some(cli) = prefs.get("cli") {
                let Some(cli_obj) = cli.as_object() else {
                    return Err(invalid());
                };
                for (key, entry) in cli_obj {
                    if !registry.get(key).is_some_and(|tool| tool.kind == ToolKind::Cli)
                        || !fields(entry, &["model", "reasoningEffort"], &["model", "reasoningEffort"])
                        || !text(&entry["model"], 256)
                        || !choice(
                            &entry["reasoningEffort"],
                            &["", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
                        )
                    {
                        return Err(invalid());
                    }
                }
                for required in ["codex", "claude"] {
                    if !cli_obj.contains_key(required) {
                        return Err(invalid());
                    }
                }
            }
            let api = &prefs["api"];
            if !fields(api, &["baseUrl", "model"], &["baseUrl", "model"])
                || !text(&api["baseUrl"], 8192)
                || !text(&api["model"], 1024)
            {
                return Err(invalid());
            }
            let asr = &prefs["asr"];
            if !fields(
                asr,
                &["enabled", "reuseToken", "baseUrl", "model", "maxMinutes", "chunkMinutes", "ffmpegPath"],
                &["enabled", "reuseToken", "baseUrl", "model", "maxMinutes", "chunkMinutes", "ffmpegPath"],
            ) || !asr["enabled"].is_boolean()
                || !asr["reuseToken"].is_boolean()
                || !text(&asr["baseUrl"], 8192)
                || !text(&asr["model"], 1024)
                || !asr["maxMinutes"].is_number()
                || !asr["chunkMinutes"].is_number()
                || !text(&asr["ffmpegPath"], 4096)
            {
                return Err(invalid());
            }
            if let Some(yc) = prefs.get("youtubeCookies") {
                if !fields(yc, &["mode", "browser", "filePath"], &["mode", "browser", "filePath"])
                    || !choice(&yc["mode"], &["none", "browser", "file"])
                    || !text(&yc["browser"], 64)
                    || !text(&yc["filePath"], 4096)
                {
                    return Err(invalid());
                }
            }
        }
    }
    if let Some(lang) = obj.get("language") {
        if !lang.is_null()
            && (!fields(lang, &["interfaceLanguage", "pageLanguage"], &["interfaceLanguage", "pageLanguage"])
                || !language_code(&lang["interfaceLanguage"])
                || !choice(&lang["pageLanguage"], &["original", "zh-CN", "en"]))
        {
            return Err(invalid());
        }
    }
    if let Some(theme) = obj.get("theme") {
        if !theme.is_null() && !choice(theme, &["system", "light", "dark"]) {
            return Err(invalid());
        }
    }
    if let Some(reading) = obj.get("reading") {
        if !reading.is_null() {
            if !fields(
                reading,
                &[
                    "theme",
                    "fontFamily",
                    "customFont",
                    "fontSize",
                    "lineWidth",
                    "lineSpacing",
                    "defaultTab",
                    "showCover",
                    "showHighlights",
                ],
                &[
                    "theme",
                    "fontFamily",
                    "customFont",
                    "fontSize",
                    "lineWidth",
                    "lineSpacing",
                    "defaultTab",
                    "showCover",
                    "showHighlights",
                ],
            ) || !choice(&reading["theme"], &["auto", "light", "sepia", "dark"])
                || !choice(&reading["fontFamily"], &["sans", "serif", "custom"])
                || !reading["customFont"].as_str().is_some_and(|s| {
                    s.is_empty() || super::system_fonts::valid_font_name(s)
                })
                || !reading["fontSize"]
                    .as_u64()
                    .is_some_and(|v| (14..=26).contains(&v))
                || !choice(&reading["lineWidth"], &["narrow", "standard", "wide"])
                || !choice(&reading["lineSpacing"], &["compact", "standard", "relaxed"])
                || !choice(&reading["defaultTab"], &["transcript", "summary"])
                || !reading["showCover"].is_boolean()
                || !reading["showHighlights"].is_boolean()
            {
                return Err(invalid());
            }
        }
    }
    if let Some(updates) = obj.get("updates") {
        if !updates.is_null()
            && (!fields(
                updates,
                &["autoCheck", "autoDownload"],
                &["autoCheck", "autoDownload"],
            ) || !updates["autoCheck"].is_boolean()
                || !updates["autoDownload"].is_boolean())
        {
            return Err(invalid());
        }
    }
    if serde_json::to_vec(value).map_err(|_| invalid())?.len() > PREFERENCES_LIMIT {
        return Err(invalid());
    }
    Ok(())
}

fn ensure_folder(folder: &Path) -> Result<()> {
    if is_symlink_or_reparse(folder.as_ref()) {
        return Err("The state folder cannot be a symbolic link".into());
    }
    match fs::symlink_metadata(folder) {
        Ok(meta) if meta.file_type().is_dir() => Ok(()),
        Ok(_) => Err("The state folder path is invalid".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            create_private_dir(folder)
                .map_err(|_| "Could not create the local state folder".to_owned())?;
            Ok(())
        }
        Err(_) => Err("Could not access the local state folder".into()),
    }
}

fn lock(folder: &Path) -> Result<fs::File> {
    lock_named(folder, ".state.lock")
}

fn read_inner(path: &Path, limit: usize) -> std::result::Result<Option<Value>, ReadError> {
    let file = match open_regular_read(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(ReadError::Other("Could not read the local state. The original file was kept".into())),
    };
    let meta = file
        .metadata()
        .map_err(|_| ReadError::Other("Could not check the state file".to_owned()))?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return Err(ReadError::Other("The state file is too large or has an invalid type".into()));
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ReadError::Other("Could not read the local state".to_owned()))?;
    if bytes.len() > limit {
        return Err(ReadError::Other("The state file is too large".into()));
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| ReadError::Corrupt("The local state file is corrupted. The original file was kept".to_owned()))
}

fn read(path: &Path, limit: usize) -> Result<Option<Value>> {
    read_inner(path, limit).map_err(ReadError::into_message)
}

fn write(path: &Path, value: &Value) -> Result<()> {
    write_with_options(path, value, false)
}

fn write_with_options(path: &Path, value: &Value, allow_external_fs: bool) -> Result<()> {
    if is_symlink_or_reparse(path.as_ref()) {
        return Err("The state file cannot be a symbolic link".into());
    }
    let folder = path.parent().ok_or("The state folder is invalid")?;
    let mut file = tempfile::NamedTempFile::new_in(folder)
        .map_err(|_| "Could not save the local state".to_owned())?;
    let perm_result = set_private_file_permissions(file.as_file());
    if let Err(err) = perm_result {
        if !(allow_external_fs && matches!(err.kind(), io::ErrorKind::Unsupported | io::ErrorKind::PermissionDenied)) {
            return Err("Could not protect the state file".into());
        }
    }
    serde_json::to_writer(&mut file, value).map_err(|_| "Could not write the local state".to_owned())?;
    file.flush()
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| "Could not flush the state file".to_owned())?;
    let temporary = file.into_temp_path();
    replace_file(&temporary, path)
        .map_err(|_| "Could not atomically save the local state".to_owned())?;
    let dir_sync = sync_directory(folder);
    if let Err(err) = dir_sync {
        if !(allow_external_fs && directory_sync_unsupported(&err)) {
            return Err("Could not flush the state folder".into());
        }
    }
    Ok(())
}

fn migrate_removed_task_tools(journal: &mut Value) {
    if let Some(tasks) = journal.get_mut("tasks").and_then(Value::as_array_mut) {
        for task in tasks {
            let Some(settings) = task.get_mut("settings").and_then(Value::as_object_mut) else {
                continue;
            };
            if settings.get("provider").is_some_and(|id| choice(id, REMOVED_AI_TOOLS)) {
                settings.insert("provider".into(), json!("codex"));
                for key in ["executable", "baseUrl", "model", "reasoningEffort"] {
                    if let Some(value) = settings.get_mut(key) {
                        *value = json!("");
                    }
                }
            }
        }
    }
}

fn migrate_removed_preference_tools(value: &mut Value) {
    let Some(prefs) = value.get_mut("preferences").and_then(Value::as_object_mut) else {
        return;
    };
    if prefs.get("provider").is_some_and(|id| choice(id, REMOVED_AI_TOOLS)) {
        prefs.insert("provider".into(), json!("codex"));
    }
    for key in ["paths", "cli"] {
        if let Some(entries) = prefs.get_mut(key).and_then(Value::as_object_mut) {
            for id in REMOVED_AI_TOOLS {
                entries.remove(*id);
            }
        }
    }
}

pub fn load_journal(data: &Path) -> Result<Value> {
    let folder = data.join("state");
    let _lock = lock(&folder)?;
    let mut value = read(&folder.join("tasks.json"), JOURNAL_LIMIT)?
        .unwrap_or_else(|| json!({"version":1,"tasks":[]}));
    migrate_removed_task_tools(&mut value);
    validate_journal(&value)?;
    Ok(value)
}

pub fn save_journal(data: &Path, value: &Value) -> Result<()> {
    validate_journal(value)?;
    let folder = data.join("state");
    let _lock = lock(&folder)?;
    write(&folder.join("tasks.json"), value)
}

pub fn load_preferences(data: &Path) -> Result<Value> {
    let folder = data.join("state");
    let _lock = lock(&folder)?;
    let Some(mut value) = read(&folder.join("preferences.json"), PREFERENCES_LIMIT)? else {
        return Ok(Value::Null);
    };
    migrate_removed_preference_tools(&mut value);
    validate_preferences(&value)?;
    Ok(value)
}

pub fn save_preferences(data: &Path, value: &Value) -> Result<()> {
    validate_preferences(value)?;
    let folder = data.join("state");
    let _lock = lock(&folder)?;
    write(&folder.join("preferences.json"), value)
}

pub fn load_reading_preferences_json(data: &Path) -> Option<String> {
    let value = load_preferences(data).ok()?;
    let reading = value.get("reading")?;
    if !reading.is_object() {
        return None;
    }
    serde_json::to_string(reading).ok()
}

fn reading_key(key: &str) -> Result<String> {
    if key.is_empty() || key.len() > 2048 || key.chars().any(char::is_control) {
        return Err("The reading source key is invalid".into());
    }
    Ok(format!("{:x}", Sha256::digest(key.as_bytes())))
}

#[cfg(test)]
pub fn load_position(data: &Path, key: &str) -> Result<Value> {
    let id = reading_key(key)?;
    let folder = data.join("reading-positions");
    let _lock = lock(&folder)?;
    let Some(value) = read(&folder.join(format!("{id}.json")), POSITION_LIMIT + 8192)? else {
        return Ok(Value::Null);
    };
    if value["key"] != key {
        return Err("The reading position belongs to a different source".into());
    }
    validate_position(&value["position"])?;
    Ok(value["position"].clone())
}

#[cfg(test)]
pub fn save_position(data: &Path, key: &str, position: &Value) -> Result<()> {
    validate_position(position)?;
    let id = reading_key(key)?;
    let folder = data.join("reading-positions");
    let _lock = lock(&folder)?;
    let path = folder.join(format!("{id}.json"));
    match read_inner(&path, POSITION_LIMIT + 8192) {
        Ok(Some(old)) => {
            if let Some(old_key) = old["key"].as_str() {
                if old_key != key {
                    return Err("The reading position belongs to a different source".into());
                }
                if old["position"]["updatedAt"].as_u64() > position["updatedAt"].as_u64() {
                    return Ok(());
                }
            }
        }
        Ok(None) => {}
        Err(ReadError::Corrupt(_)) => {
            // Self-heal a corrupted non-symlink regular file on explicit save.
        }
        Err(err) => return Err(err.into_message()),
    }
    write(&path, &json!({"key":key,"position":position}))
}

pub fn delete_position(data: &Path, key: &str) -> Result<()> {
    let id = reading_key(key)?;
    let folder = data.join("reading-positions");
    if is_symlink_or_reparse(folder.as_ref()) || !folder.exists() {
        return Ok(());
    }
    let _lock = lock(&folder)?;
    let path = folder.join(format!("{id}.json"));
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && !is_reparse_metadata(&meta) => {
            fs::remove_file(&path)
                .map_err(|_| "Could not delete the reading position record".to_owned())?;
        }
        Ok(_) => return Err("The reading position file type is invalid".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err("Could not check the reading position record".into()),
    }
    Ok(())
}

fn lock_named(folder: &Path, filename: &str) -> Result<fs::File> {
    ensure_folder(folder)?;
    lock_file(&folder.join(filename)).map_err(|_| "Could not lock the local state".to_owned())
}

fn ensure_synced_positions_dir(library: &Path) -> Result<std::path::PathBuf> {
    if is_symlink_or_reparse(library.as_ref()) {
        return Err("The library path cannot be a symbolic link".into());
    }
    let folder = library.join(".reading-positions");
    if is_symlink_or_reparse(folder.as_ref()) {
        return Err("The reading position folder cannot be a symbolic link".into());
    }
    match fs::symlink_metadata(&folder) {
        Ok(meta) if meta.file_type().is_dir() => Ok(folder),
        Ok(_) => Err("The reading position folder path is invalid".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(&folder).map_err(|_| "Could not create the reading position folder".to_owned())?;
            Ok(folder)
        }
        Err(_) => Err("Could not access the reading position folder".into()),
    }
}

fn read_validated_position_record(path: &Path, expected_key: Option<&str>) -> std::result::Result<Option<(String, Value)>, ReadError> {
    let Some(value) = read_inner(path, POSITION_LIMIT + 8192)? else {
        return Ok(None);
    };
    let Some(key) = value["key"].as_str() else {
        return Err(ReadError::Corrupt("The reading position source is invalid".into()));
    };
    if let Some(expected) = expected_key {
        if key != expected {
            return Err(ReadError::Other("The reading position belongs to a different source".into()));
        }
    } else if reading_key(key).is_err() {
        return Err(ReadError::Corrupt("The reading position source is invalid".into()));
    }
    validate_position(&value["position"]).map_err(ReadError::Corrupt)?;
    Ok(Some((key.to_owned(), value["position"].clone())))
}

pub fn load_synced_position(
    library: &Path,
    data: &Path,
    cache_dir: &Path,
    is_default: bool,
    key: &str,
) -> Result<Value> {
    let id = reading_key(key)?;
    let _lock = lock_named(cache_dir, ".reading-positions.lock")?;
    let synced_dir = library.join(".reading-positions");
    let synced = if is_symlink_or_reparse(synced_dir.as_ref()) {
        return Err("The reading position folder cannot be a symbolic link".into());
    } else if synced_dir.is_dir() {
        read_validated_position_record(&synced_dir.join(format!("{id}.json")), Some(key))
            .map_err(ReadError::into_message)?
            .map(|(_, pos)| pos)
    } else {
        None
    };
    let legacy = if is_default {
        let legacy_dir = data.join("reading-positions");
        if legacy_dir.is_dir() && !is_symlink_or_reparse(legacy_dir.as_ref()) {
            read_validated_position_record(&legacy_dir.join(format!("{id}.json")), Some(key))
                .ok()
                .flatten()
                .map(|(_, pos)| pos)
        } else {
            None
        }
    } else {
        None
    };
    match (synced, legacy) {
        (Some(a), Some(b)) => {
            if b["updatedAt"].as_u64() > a["updatedAt"].as_u64() {
                Ok(b)
            } else {
                Ok(a)
            }
        }
        (Some(a), None) => Ok(a),
        (None, Some(b)) => Ok(b),
        (None, None) => Ok(Value::Null),
    }
}

pub fn save_synced_position(
    library: &Path,
    cache_dir: &Path,
    key: &str,
    position: &Value,
) -> Result<()> {
    validate_position(position)?;
    let id = reading_key(key)?;
    let _lock = lock_named(cache_dir, ".reading-positions.lock")?;
    let folder = ensure_synced_positions_dir(library)?;
    let path = folder.join(format!("{id}.json"));
    match read_inner(&path, POSITION_LIMIT + 8192) {
        Ok(Some(old)) => {
            if let Some(old_key) = old["key"].as_str() {
                if old_key != key {
                    return Err("The reading position belongs to a different source".into());
                }
                if old["position"]["updatedAt"].as_u64() > position["updatedAt"].as_u64() {
                    return Ok(());
                }
            }
        }
        Ok(None) => {}
        Err(ReadError::Corrupt(_)) => {}
        Err(err) => return Err(err.into_message()),
    }
    write_with_options(&path, &json!({"key": key, "position": position}), true)
}

pub fn delete_synced_position(
    library: &Path,
    data: &Path,
    cache_dir: &Path,
    is_default: bool,
    key: &str,
) -> Result<()> {
    let id = reading_key(key)?;
    let _lock = lock_named(cache_dir, ".reading-positions.lock")?;
    let synced_dir = library.join(".reading-positions");
    if synced_dir.is_dir() && !is_symlink_or_reparse(synced_dir.as_ref()) {
        let path = synced_dir.join(format!("{id}.json"));
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() && !is_reparse_metadata(&meta) => {
                fs::remove_file(&path)
                    .map_err(|_| "Could not delete the reading position record".to_owned())?;
            }
            Ok(_) => return Err("The reading position file type is invalid".into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err("Could not check the reading position record".into()),
        }
    }
    if is_default {
        let _ = delete_position(data, key);
    }
    Ok(())
}

fn collect_positions_from_dir(dir: &Path, out: &mut std::collections::HashMap<String, Value>) {
    if is_symlink_or_reparse(dir.as_ref()) || !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') || !name_str.ends_with(".json") {
            continue;
        }
        let Ok(Some((key, pos))) = read_validated_position_record(&entry.path(), None) else {
            continue;
        };
        let replace = out
            .get(&key)
            .and_then(|old| old["updatedAt"].as_u64())
            .is_none_or(|old_ts| pos["updatedAt"].as_u64().unwrap_or(0) > old_ts);
        if replace {
            out.insert(key, pos);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct PositionStamp {
    size: u64,
    modified_unix_nanos: i64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PositionSummary {
    reading_key: String,
    active_tab: Option<String>,
    updated_at: u64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PositionIndexEntry {
    stamp: PositionStamp,
    summary: PositionSummary,
}

#[derive(Serialize, Deserialize)]
struct PositionIndex {
    version: u8,
    entries: BTreeMap<String, PositionIndexEntry>,
}

struct PositionFile {
    path: PathBuf,
    cache_key: String,
    stamp: Option<PositionStamp>,
}

fn position_stamp(meta: &fs::Metadata) -> Option<PositionStamp> {
    if !meta.is_file() || is_reparse_metadata(meta) || meta.len() > (POSITION_LIMIT + 8192) as u64 {
        return None;
    }
    let modified = meta.modified().ok()?;
    let nanos = match modified.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_nanos() as i128,
        Err(error) => -(error.duration().as_nanos() as i128),
    };
    Some(PositionStamp {
        size: meta.len(),
        modified_unix_nanos: i64::try_from(nanos).ok()?,
    })
}

fn position_files(dir: &Path, tag: &'static str) -> impl Iterator<Item = PositionFile> {
    let entries = if is_symlink_or_reparse(dir) { None } else { fs::read_dir(dir).ok() };
    entries.into_iter().flatten().filter_map(move |entry| {
        let entry = entry.ok()?;
        let name = entry.file_name();
        let name = name.to_str()?;
        if name.starts_with('.') || !name.ends_with(".json") {
            return None;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).ok()?;
        if !meta.is_file() || is_reparse_metadata(&meta) || meta.len() > (POSITION_LIMIT + 8192) as u64 {
            return None;
        }
        Some(PositionFile {
            path,
            cache_key: format!("{tag}/{name}"),
            stamp: position_stamp(&meta),
        })
    })
}

fn summarize_position(file: &PositionFile) -> Option<(PositionSummary, Option<PositionStamp>)> {
    let (reading_key, pos) = read_validated_position_record(&file.path, None).ok()??;
    let tab = pos["activeTab"].as_str()?;
    // Retain timestamps for positions without an anchor so the newest
    // position still wins across the synced and legacy directories.
    let active_tab = pos["tabs"][tab].is_object().then(|| tab.to_owned());
    let summary = PositionSummary {
        reading_key,
        active_tab,
        updated_at: pos["updatedAt"].as_u64()?,
    };
    let after = fs::symlink_metadata(&file.path).ok().and_then(|meta| position_stamp(&meta));
    Some((summary, after.filter(|_| after == file.stamp)))
}

pub fn list_synced_positions(
    library: &Path,
    data: &Path,
    cache_dir: &Path,
    is_default: bool,
    limit: usize,
) -> Result<Vec<Value>> {
    let cache_path = cache_dir.join(POSITION_INDEX_NAME);
    let cache_safe = !is_symlink_or_reparse(cache_dir) && !is_symlink_or_reparse(&cache_path);
    let cached = if cache_safe {
        read(&cache_path, POSITION_INDEX_LIMIT)
            .ok()
            .flatten()
            .and_then(|value| serde_json::from_value::<PositionIndex>(value).ok())
            .filter(|index| index.version == POSITION_INDEX_VERSION && index.entries.len() <= POSITION_INDEX_MAX_ENTRIES)
    } else {
        None
    };

    let mut files: Vec<_> = position_files(&library.join(".reading-positions"), "synced").collect();
    if is_default {
        files.extend(position_files(&data.join("reading-positions"), "legacy"));
    }
    let mut summaries = Vec::with_capacity(files.len());
    let mut misses = Vec::new();
    for (index, file) in files.iter().enumerate() {
        let hit = cached.as_ref().and_then(|cache| cache.entries.get(&file.cache_key)).filter(|entry| {
            Some(entry.stamp) == file.stamp
                && reading_key(&entry.summary.reading_key).is_ok()
                && entry.summary.updated_at <= 1_000_000_000_000_000
                && entry.summary.active_tab.as_deref().is_none_or(|tab| TABS.contains(&tab))
        });
        summaries.push(hit.map(|entry| (entry.summary.clone(), Some(entry.stamp))));
        if hit.is_none() {
            misses.push((index, file, None));
        }
    }
    let chunk_size = misses.len().div_ceil(6).max(1);
    thread::scope(|scope| {
        for chunk in misses.chunks_mut(chunk_size) {
            scope.spawn(|| {
                for (_, file, parsed) in chunk {
                    *parsed = summarize_position(file);
                }
            });
        }
    });
    for (index, _, parsed) in misses {
        summaries[index] = parsed;
    }

    let mut index = PositionIndex { version: POSITION_INDEX_VERSION, entries: BTreeMap::new() };
    let mut newest = HashMap::<String, (u64, Option<String>)>::new();
    for (file, parsed) in files.into_iter().zip(summaries) {
        let Some((summary, stamp)) = parsed else {
            continue;
        };
        if let Some(stamp) = stamp.filter(|_| index.entries.len() < POSITION_INDEX_MAX_ENTRIES) {
            index.entries.insert(file.cache_key, PositionIndexEntry { stamp, summary: summary.clone() });
        }
        let record = newest.entry(summary.reading_key).or_default();
        if summary.updated_at > record.0 {
            *record = (summary.updated_at, summary.active_tab);
        }
    }
    if cache_safe && cached.as_ref().map(|cache| &cache.entries) != Some(&index.entries) {
        if let Ok(Some(value)) = serde_json::to_value(&index).map(|value| {
            (value.to_string().len() <= POSITION_INDEX_LIMIT).then_some(value)
        }) {
            if ensure_folder(cache_dir).is_ok() {
                let _ = write(&cache_path, &value);
            }
        }
    }
    let mut rows: Vec<_> = newest.into_iter().filter_map(|(key, (updated_at, tab))| {
        tab.map(|tab| (updated_at, key, tab))
    }).collect();
    rows.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    rows.truncate(limit);
    Ok(rows
        .into_iter()
        .map(|(updated_at, key, tab)| {
            json!({
                "readingKey": key,
                "activeTab": tab,
                "updatedAt": updated_at,
            })
        })
        .collect())
}

pub fn count_positions(library: &Path, data: &Path, is_default: bool) -> usize {
    let mut records = std::collections::HashMap::new();
    collect_positions_from_dir(&library.join(".reading-positions"), &mut records);
    if is_default {
        collect_positions_from_dir(&data.join("reading-positions"), &mut records);
    }
    records.len()
}

pub fn migrate_positions(
    source_library: &Path,
    target_library: &Path,
    data: &Path,
    target_cache_dir: &Path,
    source_is_default: bool,
) -> Result<usize> {
    let mut records = std::collections::HashMap::new();
    collect_positions_from_dir(&source_library.join(".reading-positions"), &mut records);
    if source_is_default {
        collect_positions_from_dir(&data.join("reading-positions"), &mut records);
    }
    let mut migrated = 0usize;
    for (key, pos) in records {
        save_synced_position(target_library, target_cache_dir, &key, &pos)?;
        migrated += 1;
    }
    Ok(migrated)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn frontend_journal_round_trips_and_embedded_credentials_are_rejected() {
        let value: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/task-journal.json")).unwrap();
        let dir = tempfile::tempdir().unwrap();
        save_journal(dir.path(), &value).unwrap();
        assert_eq!(load_journal(dir.path()).unwrap(), value);
        for url in [
            "https://user:secret@example.com/v1",
            "https://example.com/v1?api_key=secret",
        ] {
            let mut bad = value.clone();
            bad["tasks"][0]["settings"]["baseUrl"] = json!(url);
            assert!(save_journal(dir.path(), &bad).is_err());
            let mut bad_asr = value.clone();
            bad_asr["tasks"][0]["settings"]["asr"]["baseUrl"] = json!(url);
            assert!(save_journal(dir.path(), &bad_asr).is_err());
        }
        assert_eq!(load_journal(dir.path()).unwrap(), value);
    }
    #[test]
    fn journal_round_trips_an_ipv6_loopback_api() {
        let mut value: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/task-journal.json")).unwrap();
        value["tasks"][0]["settings"]["baseUrl"] = json!("http://[::1]:8000/v1");
        let dir = tempfile::tempdir().unwrap();
        save_journal(dir.path(), &value).unwrap();
        assert_eq!(load_journal(dir.path()).unwrap(), value);
    }
    #[test]
    fn journal_accepts_old_and_selected_ffmpeg_paths_but_rejects_unsafe_paths() {
        let mut value: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/task-journal.json")).unwrap();
        assert!(validate_journal(&value).is_ok());
        value["tasks"][0]["settings"]["asr"]["ffmpegPath"] = json!(if cfg!(windows) {
            r"C:\Audio Tools\ffmpeg.exe"
        } else {
            "/Users/yano/Audio Tools/ffmpeg"
        });
        let dir = tempfile::tempdir().unwrap();
        save_journal(dir.path(), &value).unwrap();
        assert_eq!(load_journal(dir.path()).unwrap(), value);
        for path in ["ffmpeg", "/tmp/ffmpeg\n-version"] {
            let mut bad = value.clone();
            bad["tasks"][0]["settings"]["asr"]["ffmpegPath"] = json!(path);
            assert!(save_journal(dir.path(), &bad).is_err());
        }
        assert_eq!(load_journal(dir.path()).unwrap(), value);
    }
    fn position() -> Value {
        json!({"version":1,"updatedAt":10,"activeTab":"transcript","tabs":{"transcript":{"signature":"p1-0123456789abcdef-1","anchor":{"kind":"cue","cue":7,"endCue":8,"token":"p1-0123456789abcdef-2","occurrence":0},"offset":25.0,"ratio":0.3}},"mindmap":null})
    }
    #[test]
    fn positions_are_private_isolated_and_ignore_late_writes() {
        let dir = tempfile::tempdir().unwrap();
        let key = "https://www.youtube.com/watch?v=AbCdEfGhI12";
        save_position(dir.path(), key, &position()).unwrap();
        let mut older = position();
        older["updatedAt"] = json!(9);
        older["activeTab"] = json!("summary");
        save_position(dir.path(), key, &older).unwrap();
        assert_eq!(
            load_position(dir.path(), key).unwrap()["activeTab"],
            "transcript"
        );
        assert_eq!(
            load_position(dir.path(), "different-source").unwrap(),
            Value::Null
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir
                .path()
                .join("reading-positions")
                .join(format!("{}.json", reading_key(key).unwrap()));
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
    #[test]
    fn malformed_positions_and_symlinks_never_replace_valid_data_and_corrupt_heals() {
        let dir = tempfile::tempdir().unwrap();
        save_position(dir.path(), "a", &position()).unwrap();
        let mut bad = position();
        bad["tabs"]["transcript"]["anchor"]["cue"] = json!(-1);
        assert!(save_position(dir.path(), "a", &bad).is_err());
        assert_eq!(load_position(dir.path(), "a").unwrap(), position());
        #[cfg(unix)]
        {
            let target = dir.path().join("target");
            fs::write(&target, "unchanged").unwrap();
            let path = dir
                .path()
                .join("reading-positions")
                .join(format!("{}.json", reading_key("b").unwrap()));
            std::os::unix::fs::symlink(&target, &path).unwrap();
            assert!(save_position(dir.path(), "b", &position()).is_err());
            assert_eq!(fs::read_to_string(target).unwrap(), "unchanged");
        }

        // A corrupt non-symlink file self-heals on a valid save.
        let path_a = dir
            .path()
            .join("reading-positions")
            .join(format!("{}.json", reading_key("a").unwrap()));
        fs::write(&path_a, "{corrupt").unwrap();
        save_position(dir.path(), "a", &position()).unwrap();
        assert_eq!(load_position(dir.path(), "a").unwrap(), position());
    }
    #[test]
    fn journal_unknown_sensitive_fields_and_corruption_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let valid = json!({"version":1,"tasks":[]});
        save_journal(dir.path(), &valid).unwrap();
        assert!(save_journal(dir.path(), &json!({"version":1,"tasks":[],"token":"secret"})).is_err());
        assert_eq!(load_journal(dir.path()).unwrap(), valid);
        fs::write(dir.path().join("state/tasks.json"), "{").unwrap();
        assert!(load_journal(dir.path()).is_err());
        assert_eq!(fs::read_to_string(dir.path().join("state/tasks.json")).unwrap(), "{");
    }
    #[test]
    fn preferences_round_trip_and_reject_secret_keys() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load_preferences(dir.path()).unwrap(), Value::Null);
        let prefs = json!({
            "version": 1,
            "preferences": {
                "provider": "codex",
                "paths": {"codex": "", "claude": ""},
                "api": {"baseUrl": "https://api.example.com/v1", "model": "m"},
                "asr": {"enabled": false, "reuseToken": false, "baseUrl": "https://dashscope.aliyuncs.com/api/v1", "model": "paraformer-v2", "maxMinutes": 120, "chunkMinutes": 5, "ffmpegPath": ""}
            },
            "language": {"interfaceLanguage": "zh-CN", "pageLanguage": "original"},
            "theme": "dark"
        });
        save_preferences(dir.path(), &prefs).unwrap();
        assert_eq!(load_preferences(dir.path()).unwrap(), prefs);
        assert!(save_preferences(dir.path(), &json!({"version": 1, "apiToken": "secret"})).is_err());

        let mut with_cli = prefs.clone();
        with_cli["preferences"]["cli"] = json!({
            "codex": {"model": "gpt-6.2-sol", "reasoningEffort": "xhigh"},
            "claude": {"model": "opus", "reasoningEffort": "high"}
        });
        save_preferences(dir.path(), &with_cli).unwrap();
        assert_eq!(load_preferences(dir.path()).unwrap(), with_cli);

        let mut bad_cli = with_cli.clone();
        bad_cli["preferences"]["cli"]["codex"]["reasoningEffort"] = json!("extreme");
        assert!(save_preferences(dir.path(), &bad_cli).is_err());

        let mut with_reading = with_cli.clone();
        with_reading["reading"] = json!({
            "theme": "sepia",
            "fontFamily": "custom",
            "customFont": "PingFang SC",
            "fontSize": 20,
            "lineWidth": "narrow",
            "lineSpacing": "standard",
            "defaultTab": "summary",
            "showCover": false,
            "showHighlights": false
        });
        save_preferences(dir.path(), &with_reading).unwrap();
        assert_eq!(load_preferences(dir.path()).unwrap(), with_reading);
        let serialized = load_reading_preferences_json(dir.path()).unwrap();
        assert!(serialized.contains("\"PingFang SC\""));

        let mut bad_font = with_reading.clone();
        bad_font["reading"]["customFont"] = json!("Font</style><script>");
        assert!(save_preferences(dir.path(), &bad_font).is_err());

        let mut bad_size = with_reading.clone();
        bad_size["reading"]["fontSize"] = json!(30);
        assert!(save_preferences(dir.path(), &bad_size).is_err());

        let mut with_updates = with_reading.clone();
        with_updates["updates"] = json!({"autoCheck": true, "autoDownload": false});
        save_preferences(dir.path(), &with_updates).unwrap();
        assert_eq!(load_preferences(dir.path()).unwrap(), with_updates);

        let mut bad_updates = with_updates.clone();
        bad_updates["updates"]["autoDownload"] = json!("yes");
        assert!(save_preferences(dir.path(), &bad_updates).is_err());
    }
    #[test]
    fn journal_round_trips_cli_reasoning_effort_and_rejects_invalid_values() {
        let mut value: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/task-journal.json")).unwrap();
        value["tasks"][0]["settings"]["provider"] = json!("codex");
        value["tasks"][0]["settings"]["baseUrl"] = json!("");
        value["tasks"][0]["settings"]["model"] = json!("gpt-6.2-sol");
        value["tasks"][0]["settings"]["reasoningEffort"] = json!("xhigh");
        let dir = tempfile::tempdir().unwrap();
        save_journal(dir.path(), &value).unwrap();
        assert_eq!(load_journal(dir.path()).unwrap(), value);

        let mut bad = value.clone();
        bad["tasks"][0]["settings"]["reasoningEffort"] = json!("invalid");
        assert!(save_journal(dir.path(), &bad).is_err());
    }
    #[test]
    fn synced_positions_store_in_library_lock_in_cache_and_merge_newest_timestamps() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let default_lib = data.join("library");
        let cache = data.join("runtime/default");
        let key = "https://www.youtube.com/watch?v=AbCdEfGhI12";

        // Legacy position in data/reading-positions is still readable on default library.
        let mut legacy = position();
        legacy["updatedAt"] = json!(100);
        legacy["activeTab"] = json!("summary");
        save_position(&data, key, &legacy).unwrap();

        let loaded = load_synced_position(&default_lib, &data, &cache, true, key).unwrap();
        assert_eq!(loaded["updatedAt"], 100);
        assert_eq!(loaded["activeTab"], "summary");
        // Read-only lookup does not create .reading-positions inside the library.
        assert!(!default_lib.join(".reading-positions").exists());

        // Newer synced save writes to library/.reading-positions with lock only in cache_dir.
        let mut newer = position();
        newer["updatedAt"] = json!(200);
        newer["activeTab"] = json!("transcript");
        save_synced_position(&default_lib, &cache, key, &newer).unwrap();
        assert!(default_lib.join(".reading-positions").is_dir());
        assert!(!default_lib.join(".reading-positions/.state.lock").exists());
        assert!(cache.join(".reading-positions.lock").is_file());

        // Older write from another device does not clobber newer timestamp.
        let mut stale = position();
        stale["updatedAt"] = json!(150);
        stale["activeTab"] = json!("mindmap");
        save_synced_position(&default_lib, &cache, key, &stale).unwrap();
        let current = load_synced_position(&default_lib, &data, &cache, true, key).unwrap();
        assert_eq!(current["updatedAt"], 200);
        assert_eq!(current["activeTab"], "transcript");

        // List returns newest-first summaries.
        let key2 = "https://www.youtube.com/watch?v=XyZ01234567";
        let mut newest = position();
        newest["updatedAt"] = json!(300);
        save_synced_position(&default_lib, &cache, key2, &newest).unwrap();
        let list = list_synced_positions(&default_lib, &data, &cache, true, 10).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["readingKey"], key2);
        assert_eq!(list[1]["readingKey"], key);

        // Delete removes both synced and legacy copies on default library.
        delete_synced_position(&default_lib, &data, &cache, true, key).unwrap();
        assert_eq!(
            load_synced_position(&default_lib, &data, &cache, true, key).unwrap(),
            Value::Null
        );
    }

    #[test]
    fn position_index_matches_stamps_and_rebuilds_after_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("library");
        let cache = dir.path().join("cache");
        let folder = library.join(".reading-positions");
        fs::create_dir_all(&folder).unwrap();
        let path = folder.join("position.json");
        let key = "local:cache-test";
        let mut pos = position();
        pos["updatedAt"] = json!(100);
        let original = json!({"key": key, "position": pos}).to_string();
        fs::write(&path, original.as_bytes()).unwrap();
        let list = || list_synced_positions(&library, dir.path(), &cache, false, 10).unwrap();
        assert_eq!(list()[0]["updatedAt"], 100);
        assert!(!cache.join(".reading-positions.lock").exists());

        let index_path = cache.join(POSITION_INDEX_NAME);
        let saved_index = fs::read(&index_path).unwrap();
        let mtime = fs::metadata(&path).unwrap().modified().unwrap();
        let times = fs::FileTimes::new().set_modified(mtime);
        let set_times = |times| fs::OpenOptions::new().write(true).open(&path).unwrap().set_times(times).unwrap();
        fs::write(&path, "x".repeat(original.len())).unwrap();
        set_times(times);
        assert_eq!(list()[0]["updatedAt"], 100, "a matching stamp reuses the cached summary");
        assert_eq!(fs::read(&index_path).unwrap(), saved_index);

        fs::write(&path, "x".repeat(original.len() + 1)).unwrap();
        set_times(times);
        assert!(list().is_empty(), "a changed size invalidates the cache");
        let updated = original.replace("\"updatedAt\":100", "\"updatedAt\":200");
        fs::write(&path, &updated).unwrap();
        set_times(times);
        assert_eq!(list()[0]["updatedAt"], 200);

        fs::write(&path, original).unwrap();
        set_times(fs::FileTimes::new().set_modified(mtime + std::time::Duration::from_secs(1)));
        assert_eq!(list()[0]["updatedAt"], 100, "a changed mtime invalidates the cache");
        fs::write(&index_path, "incomplete JSON").unwrap();
        assert_eq!(list()[0]["updatedAt"], 100);
        assert_eq!(read(&index_path, POSITION_INDEX_LIMIT).unwrap().unwrap()["version"], POSITION_INDEX_VERSION);

        fs::remove_file(&path).unwrap();
        assert!(list().is_empty());
        assert_eq!(read(&index_path, POSITION_INDEX_LIMIT).unwrap().unwrap()["entries"], json!({}));
    }

    #[test]
    fn cached_positions_keep_dedup_order_and_filter_after_choosing_newest() {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("library");
        let cache = dir.path().join("cache");
        let mut pos = position();
        pos["updatedAt"] = json!(200);
        for key in ["local:two", "local:one", "local:hidden"] {
            save_position(dir.path(), key, &pos).unwrap();
        }
        pos["updatedAt"] = json!(300);
        pos["tabs"] = json!({});
        save_synced_position(&library, &cache, "local:hidden", &pos).unwrap();

        let list = |limit| list_synced_positions(&library, dir.path(), &cache, true, limit).unwrap();
        let first = list(10);
        assert_eq!(first.len(), 2);
        assert_eq!(first[0]["readingKey"], "local:one");
        assert_eq!(first[1]["readingKey"], "local:two");
        assert_eq!(list(1), first[..1]);
    }

    #[cfg(unix)]
    #[test]
    fn position_index_ignores_symlinked_cache_and_source_files() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("library");
        let cache = dir.path().join("cache");
        let key = "local:symlink-test";
        save_synced_position(&library, &cache, key, &position()).unwrap();
        let external = dir.path().join("external.json");
        fs::write(&external, b"leave this alone").unwrap();
        symlink(&external, cache.join(POSITION_INDEX_NAME)).unwrap();
        let list = || list_synced_positions(&library, dir.path(), &cache, false, 10).unwrap();
        assert_eq!(list().len(), 1);
        let source = library.join(".reading-positions").join(format!("{}.json", reading_key(key).unwrap()));
        let outside_position = dir.path().join("outside-position.json");
        fs::rename(&source, &outside_position).unwrap();
        symlink(&outside_position, &source).unwrap();
        assert!(list().is_empty());
        assert_eq!(fs::read(&external).unwrap(), b"leave this alone");
    }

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
        value["preferences"]["paths"]["tool-x"] = json!(if cfg!(windows) {
            r"C:\Tools\toolx.exe"
        } else {
            "/usr/local/bin/toolx"
        });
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

    #[test]
    fn reads_preferences_with_removed_tools_without_rewriting_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let state = root.join("state");
        let guard = lock(&state).unwrap();
        let path = state.join("preferences.json");
        let mut old = preferences("opencode");
        old["preferences"]["paths"]["copilot"] = json!("/fixture/copilot");
        old["preferences"]["cli"] = json!({
            "codex": {"model": "saved-codex-model", "reasoningEffort": ""},
            "claude": {"model": "", "reasoningEffort": ""}
        });
        for id in REMOVED_AI_TOOLS {
            old["preferences"]["paths"][*id] = json!("/fixture/retired");
            old["preferences"]["cli"][*id] = json!({"model": "retired/model", "reasoningEffort": ""});
        }
        write(&path, &old).unwrap();
        let before = fs::read(&path).unwrap();
        drop(guard);

        let loaded = load_preferences(root).unwrap();
        let mut expected = old.clone();
        expected["preferences"]["provider"] = json!("codex");
        for key in ["paths", "cli"] {
            for id in REMOVED_AI_TOOLS {
                expected["preferences"][key].as_object_mut().unwrap().remove(*id);
            }
        }
        assert_eq!(loaded, expected);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(save_preferences(root, &old).is_err());

        old["preferences"]["paths"]["unknown"] = json!("");
        write(&path, &old).unwrap();
        assert!(load_preferences(root).is_err());
    }

    #[test]
    fn restores_old_tasks_without_reusing_removed_tools_or_losing_progress() {
        let mut old: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/task-journal.json")).unwrap();
        let tasks = old["tasks"].as_array_mut().unwrap();
        let seed = tasks[0].clone();
        tasks.clear();
        for id in REMOVED_AI_TOOLS {
            let mut task = seed.clone();
            task["id"] = json!(id);
            task["settings"]["provider"] = json!(id);
            task["settings"]["model"] = json!("retired/model");
            task["settings"]["executable"] = json!("/fixture/retired");
            tasks.push(task);
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let state = root.join("state");
        let guard = lock(&state).unwrap();
        let path = state.join("tasks.json");
        write(&path, &old).unwrap();
        let before = fs::read(&path).unwrap();
        drop(guard);

        let loaded = load_journal(root).unwrap();
        let mut expected = old.clone();
        for task in expected["tasks"].as_array_mut().unwrap() {
            task["settings"]["provider"] = json!("codex");
            task["settings"]["model"] = json!("");
            task["settings"]["executable"] = json!("");
            task["settings"]["baseUrl"] = json!("");
            if let Some(effort) = task["settings"].get_mut("reasoningEffort") {
                *effort = json!("");
            }
        }
        assert_eq!(loaded, expected);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(save_journal(root, &old).is_err());
        save_journal(root, &loaded).unwrap();
        assert_eq!(load_journal(root).unwrap(), loaded);
    }
}
