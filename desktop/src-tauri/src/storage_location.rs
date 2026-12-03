//! User-selectable library storage location, safe migration, and iCloud Drive sync support.
use std::{
    collections::HashSet,
    fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    archive::{folder_source_key, lock_archive, transcript_source_key},
    durable_state,
    platform::{
        create_private_dir, create_regular_file, is_reparse_metadata, is_symlink_or_reparse,
        lock_file, open_regular_read, replace_file, set_private_file_permissions, sync_directory,
    },
    types::{details, AppResult},
};

const CONFIG_LIMIT: usize = 16 * 1024;
const SKIP_MIGRATION_FILES: &[&str] = &[
    ".reader.html",
    ".reader-cache.json",
    ".ai-checkpoints",
    ".generation-identity.json",
    ".DS_Store",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StorageMode {
    Default,
    Icloud,
    Custom,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageConfig {
    pub version: u32,
    pub mode: StorageMode,
    #[serde(default)]
    pub custom_path: Option<String>,
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            version: 1,
            mode: StorageMode::Default,
            custom_path: None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageLocationStatus {
    pub mode: StorageMode,
    pub active_path: String,
    pub default_path: String,
    pub icloud_path: Option<String>,
    pub icloud_available: bool,
    pub custom_path: Option<String>,
    pub is_in_icloud_drive: bool,
    pub env_override: bool,
    pub article_count: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTargetInspection {
    pub mode: StorageMode,
    pub current_path: String,
    pub target_path: String,
    pub same_location: bool,
    pub current_article_count: usize,
    pub current_position_count: usize,
    pub target_exists: bool,
    pub target_article_count: usize,
    pub target_other_entries: usize,
    pub is_icloud_target: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySwitchResult {
    pub status: StorageLocationStatus,
    pub migrated_articles: usize,
    pub skipped_articles: usize,
    pub migrated_positions: usize,
    pub previous_path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IcloudSyncResult {
    pub triggered: bool,
    pub pending_placeholders: usize,
}

pub fn cache_dir_for(data: &Path, library: &Path) -> PathBuf {
    let normalized = normalize_lexical(library);
    let digest = format!(
        "{:x}",
        Sha256::digest(normalized.to_string_lossy().as_bytes())
    );
    data.join("runtime").join(&digest[..24])
}

pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        path.to_path_buf()
    } else {
        out
    }
}

pub fn icloud_drive_root() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = crate::platform::home_dir()?;
        let root = home
            .join("Library")
            .join("Mobile Documents")
            .join("com~apple~CloudDocs");
        fs::symlink_metadata(&root)
            .ok()
            .filter(|meta| meta.file_type().is_dir() && !is_reparse_metadata(&meta))
            .map(|_| root)
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

pub fn icloud_library_path_from(icloud_root: Option<&Path>) -> Option<PathBuf> {
    icloud_root.map(|root| root.join("LinkRead"))
}

pub fn is_path_in_icloud_drive(path: &Path, icloud_root: Option<&Path>) -> bool {
    let Some(root) = icloud_root else {
        return false;
    };
    let normalized_path = normalize_lexical(path);
    let normalized_root = normalize_lexical(root);
    normalized_path.starts_with(&normalized_root) && normalized_path != normalized_root
}

fn ensure_state_dir(data: &Path) -> AppResult<PathBuf> {
    let folder = data.join("state");
    if is_symlink_or_reparse(data.as_ref()) || is_symlink_or_reparse(folder.as_ref()) {
        return Err("The app state folder cannot be a symbolic link".into());
    }
    match fs::symlink_metadata(&folder) {
        Ok(meta) if meta.file_type().is_dir() => Ok(folder),
        Ok(_) => Err("The app state folder path is invalid".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            create_private_dir(&folder)
                .map_err(|_| "Could not create the app state folder".to_owned())?;
            Ok(folder)
        }
        Err(_) => Err("Could not access the app state folder".into()),
    }
}

fn lock_storage_config(folder: &Path) -> AppResult<fs::File> {
    lock_file(&folder.join(".storage.lock"))
        .map_err(|_| "Could not lock the storage location configuration".to_owned())
}

fn validate_config(config: &StorageConfig) -> AppResult<()> {
    if config.version != 1 {
        return Err("The storage location configuration version is not supported".into());
    }
    if let Some(path) = config.custom_path.as_deref() {
        if path.is_empty()
            || path.len() > 4096
            || path.chars().any(char::is_control)
            || !Path::new(path).is_absolute()
            || Path::new(path)
                .components()
                .any(|c| matches!(c, Component::ParentDir))
        {
            return Err("The custom storage path format is invalid".into());
        }
    }
    if config.mode == StorageMode::Custom && config.custom_path.is_none() {
        return Err("Choose a custom library folder".into());
    }
    Ok(())
}

pub fn load_config(data: &Path) -> AppResult<StorageConfig> {
    let state = data.join("state");
    if is_symlink_or_reparse(&state) {
        return Err("The app state folder cannot be a symbolic link".into());
    }
    let path = state.join("storage.json");
    let file = match open_regular_read(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(StorageConfig::default()),
        Err(_) => return Err("Could not read the storage location configuration".into()),
    };
    let meta = file
        .metadata()
        .map_err(|_| "Could not inspect the storage location configuration".to_owned())?;
    if !meta.is_file() || meta.len() > CONFIG_LIMIT as u64 {
        return Err("The storage location configuration file is invalid".into());
    }
    let mut bytes = Vec::new();
    file.take(CONFIG_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Could not read the storage location configuration".to_owned())?;
    if bytes.len() > CONFIG_LIMIT {
        return Err("The storage location configuration file is too large".into());
    }
    let config: StorageConfig =
        serde_json::from_slice(&bytes).map_err(|_| "The storage location configuration file is corrupted".to_owned())?;
    validate_config(&config)?;
    Ok(config)
}

pub fn save_config(data: &Path, config: &StorageConfig) -> AppResult<()> {
    validate_config(config)?;
    let folder = ensure_state_dir(data)?;
    let _lock = lock_storage_config(&folder)?;
    let path = folder.join("storage.json");
    if is_symlink_or_reparse(path.as_ref()) {
        return Err("The storage location configuration file cannot be a symbolic link".into());
    }
    let mut temp = tempfile::NamedTempFile::new_in(&folder)
        .map_err(|_| "Could not save the storage location configuration".to_owned())?;
    set_private_file_permissions(temp.as_file())
        .map_err(|_| "Could not protect the storage location configuration".to_owned())?;
    serde_json::to_writer_pretty(&mut temp, config)
        .and_then(|_| temp.write_all(b"\n").map_err(serde_json::Error::io))
        .map_err(|_| "Could not write the storage location configuration".to_owned())?;
    temp.flush()
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|_| "Could not flush the storage location configuration".to_owned())?;
    let temporary = temp.into_temp_path();
    replace_file(&temporary, &path)
        .map_err(|_| "Could not atomically save the storage location configuration".to_owned())?;
    sync_directory(&folder).map_err(|_| "Could not flush the state folder".to_owned())?;
    Ok(())
}

pub fn resolve_startup_library(
    data: &Path,
    env_override: Option<&Path>,
    icloud_root: Option<&Path>,
) -> PathBuf {
    let default_library = data.join("library");
    if let Some(override_path) = env_override {
        return override_path.to_path_buf();
    }
    let Ok(config) = load_config(data) else {
        return default_library;
    };
    match config.mode {
        StorageMode::Default => default_library,
        StorageMode::Icloud => icloud_library_path_from(icloud_root).unwrap_or_else(|| {
            // Preserve the expected iCloud path if HOME is known so we don't silently
            // write to the local default library while the user expects iCloud Drive.
            #[cfg(target_os = "macos")]
            if let Some(home) = crate::platform::home_dir() {
                return home.join("Library/Mobile Documents/com~apple~CloudDocs/LinkRead");
            }
            default_library
        }),
        StorageMode::Custom => config
            .custom_path
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or(default_library),
    }
}

fn forbidden_roots(data: &Path, icloud_root: Option<&Path>) -> Vec<PathBuf> {
    #[cfg(not(windows))]
    let mut roots: Vec<PathBuf> = [
        "/",
        "/System",
        "/Library",
        "/Applications",
        "/Users",
        "/Volumes",
        "/bin",
        "/sbin",
        "/usr",
        "/etc",
        "/var",
        "/tmp",
        "/private",
    ]
    .into_iter()
    .map(PathBuf::from)
    .collect();
    #[cfg(windows)]
    let mut roots: Vec<PathBuf> = crate::platform::home_dir().into_iter().collect();
    #[cfg(not(windows))]
    if let Some(home) = crate::platform::home_dir() {
        let library = home.join("Library");
        roots.push(home.clone());
        roots.push(library.clone());
        roots.push(library.join("Application Support"));
        roots.push(library.join("Mobile Documents"));
    }
    if let Some(icloud) = icloud_root {
        roots.push(normalize_lexical(icloud));
    }
    let normalized_data = normalize_lexical(data);
    roots.push(normalized_data.clone());
    for reserved in [
        "state",
        "asr",
        "reading-positions",
        "runtime",
        "subtitle-imports",
    ] {
        roots.push(normalized_data.join(reserved));
    }
    roots
}

#[cfg(windows)]
fn windows_path_is_inside(path: &Path, root: &Path) -> bool {
    let key = |path: &Path| {
        let path = path.to_string_lossy().replace('/', "\\").to_lowercase();
        let path = if let Some(unc) = path.strip_prefix(r"\\?\unc\") {
            [r"\\", unc].concat()
        } else {
            path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned()
        };
        path.trim_end_matches('\\').to_owned()
    };
    let path = key(path);
    let root = key(root);
    path == root
        || path
            .strip_prefix(&root)
            .is_some_and(|rest| rest.starts_with('\\'))
}

#[cfg(windows)]
fn is_windows_system_directory(path: &Path) -> bool {
    // Resolve existing ancestors to also handle DOS short names at protected roots.
    let resolved = path.ancestors().find_map(|ancestor| ancestor.canonicalize().ok());
    [
        "SystemRoot",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
    ]
    .into_iter()
    .filter_map(std::env::var_os)
    .map(PathBuf::from)
    .filter(|root| root.is_absolute())
    .any(|root| {
        windows_path_is_inside(path, &root)
            || resolved.as_deref().is_some_and(|path| {
                let root = root.canonicalize().unwrap_or(root);
                windows_path_is_inside(path, &root)
            })
    })
}

pub fn validate_target_path(
    target: &Path,
    data: &Path,
    icloud_root: Option<&Path>,
) -> AppResult<PathBuf> {
    let raw = target
        .to_str()
        .ok_or_else(|| "The selected folder path contains characters that cannot be represented".to_owned())?;
    if raw.is_empty()
        || raw.len() > 4096
        || raw.chars().any(char::is_control)
        || !target.is_absolute()
        || target
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("Choose a valid absolute path to a local folder".into());
    }
    let normalized = normalize_lexical(target);
    #[cfg(windows)]
    {
        use std::path::Prefix;

        let ordinary_path = matches!(normalized.components().next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(),
                Prefix::Disk(_) | Prefix::VerbatimDisk(_) | Prefix::UNC(..) | Prefix::VerbatimUNC(..)));
        if !ordinary_path
            || normalized.parent().is_none()
            || normalized.ancestors().any(is_symlink_or_reparse)
            || is_windows_system_directory(&normalized)
        {
            return Err(
                "Choose a dedicated folder outside Windows system directories and symbolic links."
                    .into(),
            );
        }
    }
    let default_library = normalize_lexical(&data.join("library"));
    let normalized_data = normalize_lexical(data);

    // Reject symlinks on target or its parent if it doesn't exist yet.
    if let Ok(meta) = fs::symlink_metadata(&normalized) {
        if is_reparse_metadata(&meta) {
            return Err(
                "The library location cannot be a symbolic link. Choose a real folder.".into(),
            );
        }
        if !meta.file_type().is_dir() {
            return Err("The selected path is not a folder.".into());
        }
    } else if let Some(parent) = normalized.parent() {
        if let Ok(meta) = fs::symlink_metadata(parent) {
            if is_reparse_metadata(&meta) || !meta.file_type().is_dir() {
                return Err("The parent path of the selected folder is unavailable".into());
            }
        }
    }

    // Reject system roots, HOME, iCloud Drive root directly, and app internal dirs.
    let forbidden = forbidden_roots(data, icloud_root);
    if forbidden
        .iter()
        .any(|blocked| normalize_lexical(blocked) == normalized)
    {
        return Err(
            "Choose a dedicated subfolder (such as LinkRead) instead of a system directory, your home folder, the private app data folder, or the iCloud Drive root."
                .into(),
        );
    }
    #[cfg(not(windows))]
    let inside_data = normalized != default_library && normalized.starts_with(&normalized_data);
    #[cfg(windows)]
    let inside_data = !(windows_path_is_inside(&normalized, &default_library)
        && windows_path_is_inside(&default_library, &normalized))
        && windows_path_is_inside(&normalized, &normalized_data);
    if inside_data {
        return Err(
            "Cannot use the internal application configuration directory as a library folder."
                .into(),
        );
    }
    Ok(normalized)
}

pub fn resolve_target(
    mode: StorageMode,
    custom_path: Option<&str>,
    data: &Path,
    icloud_root: Option<&Path>,
) -> AppResult<(StorageMode, PathBuf, Option<String>)> {
    let default_library = normalize_lexical(&data.join("library"));
    match mode {
        StorageMode::Default => Ok((StorageMode::Default, default_library, None)),
        StorageMode::Icloud => {
            let Some(path) = icloud_library_path_from(icloud_root) else {
                return Err(
                    "iCloud Drive is not enabled on this Mac. Enable iCloud Drive in System Settings → Apple Account → iCloud and try again."
                        .into(),
                );
            };
            let validated = validate_target_path(&path, data, icloud_root)?;
            Ok((StorageMode::Icloud, validated, None))
        }
        StorageMode::Custom => {
            let raw = custom_path
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Choose the target folder".to_owned())?;
            let validated = validate_target_path(Path::new(raw), data, icloud_root)?;
            // If user explicitly picks the default library or standard iCloud folder,
            // normalize cleanly to the matching mode.
            if validated == default_library {
                return Ok((StorageMode::Default, validated, None));
            }
            if icloud_library_path_from(icloud_root)
                .as_deref()
                .map(normalize_lexical)
                .as_ref()
                == Some(&validated)
            {
                return Ok((StorageMode::Icloud, validated, None));
            }
            let saved = validated
                .to_str()
                .ok_or_else(|| "The selected folder path contains characters that cannot be represented".to_owned())?
                .to_owned();
            Ok((StorageMode::Custom, validated, Some(saved)))
        }
    }
}

fn is_published_article_folder(folder: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(folder) else {
        return false;
    };
    if !meta.file_type().is_dir() || is_reparse_metadata(&meta) {
        return false;
    }
    let manifest = folder.join("manifest.json");
    let legacy = folder.join("article.html");
    let has_marker = fs::symlink_metadata(&manifest)
        .is_ok_and(|m| m.file_type().is_file() && !is_reparse_metadata(&m))
        || fs::symlink_metadata(&legacy)
            .is_ok_and(|m| m.file_type().is_file() && !is_reparse_metadata(&m));
    has_marker
}

pub fn count_published_articles(library: &Path) -> usize {
    let Ok(meta) = fs::symlink_metadata(library) else {
        return 0;
    };
    if !meta.file_type().is_dir() || is_reparse_metadata(&meta) {
        return 0;
    }
    let Ok(entries) = fs::read_dir(library) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                return false;
            };
            !name_str.starts_with('.') && is_published_article_folder(&entry.path())
        })
        .count()
}

fn count_non_article_entries(folder: &Path) -> usize {
    let Ok(meta) = fs::symlink_metadata(folder) else {
        return 0;
    };
    if !meta.file_type().is_dir() || is_reparse_metadata(&meta) {
        return 0;
    }
    let Ok(entries) = fs::read_dir(folder) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                return true;
            };
            if name_str.starts_with('.') {
                return false;
            }
            !is_published_article_folder(&entry.path())
        })
        .count()
}

pub fn build_status(
    data: &Path,
    active_library: &Path,
    env_override: bool,
    icloud_root: Option<&Path>,
) -> StorageLocationStatus {
    let default_path = normalize_lexical(&data.join("library"));
    let active_normalized = normalize_lexical(active_library);
    let icloud_path = icloud_library_path_from(icloud_root).map(|p| normalize_lexical(&p));
    let config = load_config(data).unwrap_or_default();
    let mode = if env_override {
        if active_normalized == default_path {
            StorageMode::Default
        } else if icloud_path.as_ref() == Some(&active_normalized) {
            StorageMode::Icloud
        } else {
            StorageMode::Custom
        }
    } else {
        config.mode
    };
    StorageLocationStatus {
        mode,
        active_path: active_normalized.to_string_lossy().into_owned(),
        default_path: default_path.to_string_lossy().into_owned(),
        icloud_path: icloud_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        icloud_available: icloud_root.is_some(),
        custom_path: if mode == StorageMode::Custom {
            Some(active_normalized.to_string_lossy().into_owned())
        } else {
            config.custom_path
        },
        is_in_icloud_drive: is_path_in_icloud_drive(&active_normalized, icloud_root),
        env_override,
        article_count: count_published_articles(&active_normalized),
    }
}

fn check_non_overlapping(current: &Path, target: &Path) -> AppResult<()> {
    let a = normalize_lexical(current);
    let b = normalize_lexical(target);
    if a == b {
        return Ok(());
    }
    #[cfg(not(windows))]
    let overlap = a.starts_with(&b) || b.starts_with(&a);
    #[cfg(windows)]
    let overlap = windows_path_is_inside(&a, &b) || windows_path_is_inside(&b, &a);
    if overlap {
        return Err("The new location cannot be inside or above the current library folder. Choose a separate folder.".into());
    }
    Ok(())
}

fn verify_writable_dir(target: &Path, create: bool) -> AppResult<()> {
    if is_symlink_or_reparse(target.as_ref()) {
        return Err("The library location cannot be a symbolic link".into());
    }
    match fs::symlink_metadata(target) {
        Ok(meta) if meta.file_type().is_dir() => {}
        Ok(_) => return Err("The selected path is not a folder".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if create {
                fs::create_dir_all(target)
                    .map_err(|err| details("Could not create the target library folder", err))?;
            } else {
                // Check nearest existing ancestor is a writable directory.
                let mut ancestor = target.parent();
                while let Some(dir) = ancestor {
                    if let Ok(meta) = fs::symlink_metadata(dir) {
                        if is_reparse_metadata(&meta) || !meta.file_type().is_dir() {
                            return Err("The target parent path is unavailable".into());
                        }
                        let probe = tempfile::NamedTempFile::new_in(dir)
                            .map_err(|err| details("The selected location is not writable.", err))?;
                        drop(probe);
                        return Ok(());
                    }
                    ancestor = dir.parent();
                }
                return Err("The target parent folder does not exist".into());
            }
        }
        Err(error) => return Err(details("Could not access the selected folder", error)),
    }
    let probe =
        tempfile::NamedTempFile::new_in(target).map_err(|err| details("The selected folder is not writable.", err))?;
    drop(probe);
    Ok(())
}

pub fn inspect_target(
    data: &Path,
    current_library: &Path,
    mode: StorageMode,
    custom_path: Option<&str>,
    icloud_root: Option<&Path>,
) -> AppResult<LibraryTargetInspection> {
    let (resolved_mode, target_path, _) = resolve_target(mode, custom_path, data, icloud_root)?;
    let current = normalize_lexical(current_library);
    let same_location = current == target_path;
    if !same_location {
        check_non_overlapping(&current, &target_path)?;
        verify_writable_dir(&target_path, false)?;
    }
    let default_library = normalize_lexical(&data.join("library"));
    let current_is_default = current == default_library;
    let target_exists = fs::symlink_metadata(&target_path)
        .is_ok_and(|meta| meta.file_type().is_dir() && !is_reparse_metadata(&meta));
    Ok(LibraryTargetInspection {
        mode: resolved_mode,
        current_path: current.to_string_lossy().into_owned(),
        target_path: target_path.to_string_lossy().into_owned(),
        same_location,
        current_article_count: count_published_articles(&current),
        current_position_count: durable_state::count_positions(&current, data, current_is_default),
        target_exists,
        target_article_count: if target_exists {
            count_published_articles(&target_path)
        } else {
            0
        },
        target_other_entries: if target_exists {
            count_non_article_entries(&target_path)
        } else {
            0
        },
        is_icloud_target: is_path_in_icloud_drive(&target_path, icloud_root),
    })
}

fn copy_durable_article(source: &Path, staging: &Path) -> io::Result<()> {
    fs::create_dir(staging)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if SKIP_MIGRATION_FILES.contains(&name_str) || name_str.starts_with(".linkread-") {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if is_reparse_metadata(&meta) || !meta.file_type().is_file() {
            continue;
        }
        let mut src = open_regular_read(&path)?;
        let dst_path = staging.join(name);
        let mut dst = create_regular_file(&dst_path, 0o644)?;
        io::copy(&mut src, &mut dst)?;
        dst.flush()?;
        dst.sync_all()?;
    }
    Ok(())
}

fn collect_existing_target_articles(target: &Path) -> (HashSet<String>, HashSet<String>) {
    let mut names = HashSet::new();
    let mut keys = HashSet::new();
    let Ok(entries) = fs::read_dir(target) else {
        return (names, keys);
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if !is_published_article_folder(&path) {
            continue;
        }
        names.insert(name_str.to_owned());
        if let Some(key) = folder_source_key(name_str)
            .or_else(|| transcript_source_key(&path.join("transcript.json")))
        {
            keys.insert(key);
        }
    }
    (names, keys)
}

fn ensure_cache_dir(dir: &Path) -> AppResult<()> {
    if is_symlink_or_reparse(dir.as_ref()) {
        return Err("The local cache folder cannot be a symbolic link".into());
    }
    create_private_dir(dir)
        .map_err(|error| details("Could not create the local cache folder", error))?;
    Ok(())
}

pub fn switch_library(
    data: &Path,
    current_library: &Path,
    mode: StorageMode,
    custom_path: Option<&str>,
    migrate: bool,
    icloud_root: Option<&Path>,
) -> AppResult<(PathBuf, LibrarySwitchResult)> {
    let (resolved_mode, target_path, saved_custom) =
        resolve_target(mode, custom_path, data, icloud_root)?;
    let current = normalize_lexical(current_library);
    let default_library = normalize_lexical(&data.join("library"));
    let current_is_default = current == default_library;
    let same_location = current == target_path;

    if !same_location {
        check_non_overlapping(&current, &target_path)?;
    }
    verify_writable_dir(&target_path, true)?;

    let mut migrated_articles = 0usize;
    let mut skipped_articles = 0usize;
    let mut migrated_positions = 0usize;

    if migrate && !same_location {
        let source_cache = cache_dir_for(data, &current);
        let target_cache = cache_dir_for(data, &target_path);
        ensure_cache_dir(&source_cache)?;
        ensure_cache_dir(&target_cache)?;
        // Acquire locks in deterministic path order to avoid AB-BA deadlocks.
        let (_first_lock, _second_lock) = if source_cache <= target_cache {
            (lock_archive(&source_cache)?, lock_archive(&target_cache)?)
        } else {
            (lock_archive(&target_cache)?, lock_archive(&source_cache)?)
        };

        let (mut target_names, mut target_keys) = collect_existing_target_articles(&target_path);

        if fs::symlink_metadata(&current)
            .is_ok_and(|meta| meta.file_type().is_dir() && !is_reparse_metadata(&meta))
        {
            let entries = fs::read_dir(&current)
                .map_err(|error| details("Could not read the current library folder", error))?;
            let mut folders: Vec<(String, PathBuf)> = entries
                .flatten()
                .filter_map(|entry| {
                    let name = entry.file_name().to_str()?.to_owned();
                    if name.starts_with('.') {
                        return None;
                    }
                    let path = entry.path();
                    is_published_article_folder(&path).then_some((name, path))
                })
                .collect();
            folders.sort_by(|a, b| a.0.cmp(&b.0));

            for (index, (name, source_folder)) in folders.into_iter().enumerate() {
                let source_key = folder_source_key(&name)
                    .or_else(|| transcript_source_key(&source_folder.join("transcript.json")));
                let already_exists = target_names.contains(&name)
                    || source_key
                        .as_ref()
                        .is_some_and(|key| target_keys.contains(key));
                if already_exists {
                    skipped_articles += 1;
                    continue;
                }
                let staging_name = format!(
                    ".linkread-migrate-{}-{index}",
                    std::process::id()
                );
                let staging = target_path.join(&staging_name);
                if staging.exists() {
                    let _ = fs::remove_dir_all(&staging);
                }
                if let Err(error) = copy_durable_article(&source_folder, &staging) {
                    let _ = fs::remove_dir_all(&staging);
                    return Err(details("Could not migrate article files; your existing library was not modified.", error));
                }
                let destination = target_path.join(&name);
                if let Err(error) = fs::rename(&staging, &destination) {
                    let _ = fs::remove_dir_all(&staging);
                    return Err(details("Could not publish migrated articles; your existing library was not modified.", error));
                }
                target_names.insert(name);
                if let Some(key) = source_key {
                    target_keys.insert(key);
                }
                migrated_articles += 1;
            }
        }

        migrated_positions = durable_state::migrate_positions(
            &current,
            &target_path,
            data,
            &target_cache,
            current_is_default,
        )?;
    }

    let config = StorageConfig {
        version: 1,
        mode: resolved_mode,
        custom_path: saved_custom,
    };
    save_config(data, &config)?;

    let status = build_status(data, &target_path, false, icloud_root);
    let result = LibrarySwitchResult {
        status,
        migrated_articles,
        skipped_articles,
        migrated_positions,
        previous_path: current.to_string_lossy().into_owned(),
    };
    Ok((target_path, result))
}

fn is_icloud_dataless(meta: &fs::Metadata) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        const SF_DATALESS: u32 = 0x4000_0000;
        meta.file_type().is_file() && (meta.st_flags() & SF_DATALESS) != 0
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = meta;
        false
    }
}

pub fn count_icloud_placeholders(library: &Path) -> usize {
    let Ok(entries) = fs::read_dir(library) else {
        return 0;
    };
    let mut pending = 0usize;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.ends_with(".icloud") {
            pending += 1;
            continue;
        }
        let path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if is_icloud_dataless(&meta) {
                pending += 1;
                continue;
            }
            if meta.file_type().is_dir() && !is_reparse_metadata(&meta) {
                if let Ok(children) = fs::read_dir(&path) {
                    for child in children.flatten() {
                        if child.file_name().to_string_lossy().ends_with(".icloud")
                            || fs::symlink_metadata(child.path())
                                .is_ok_and(|child_meta| is_icloud_dataless(&child_meta))
                        {
                            pending += 1;
                        }
                    }
                }
            }
        }
    }
    pending
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_article(library: &Path, name: &str, url: &str) {
        let folder = library.join(name);
        fs::create_dir_all(&folder).unwrap();
        fs::write(
            folder.join("manifest.json"),
            r#"{"version":1,"document_type":"linkread_manifest","publishedAt":1,"hasAnalysis":true}"#,
        )
        .unwrap();
        fs::write(
            folder.join("transcript.json"),
            serde_json::json!({
                "schema_version": "1.0",
                "source": { "platform": "youtube", "title": name, "url": url },
                "transcript_source": "subtitle",
                "segments": [{ "start_ms": 0, "text": "hello" }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            folder.join(".reading-state.json"),
            r#"{"version":1,"isRead":true,"isStarred":true}"#,
        )
        .unwrap();
        // Disposable files that must NOT be copied during migration.
        fs::write(folder.join(".reader.html"), "<html>cached</html>").unwrap();
        fs::write(folder.join(".reader-cache.json"), "{}").unwrap();
        fs::create_dir_all(folder.join(".ai-checkpoints")).unwrap();
        fs::write(folder.join(".ai-checkpoints/batch.json"), "{}").unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_protected_roots_compare_case_insensitively_at_component_boundaries() {
        let root = Path::new(r"C:\Program Files");
        assert!(windows_path_is_inside(
            Path::new(r"c:\PROGRAM FILES\LinkRead"),
            root
        ));
        assert!(windows_path_is_inside(
            Path::new(r"\\?\C:\Program Files"),
            root
        ));
        assert!(!windows_path_is_inside(
            Path::new(r"C:\Program Files Backup"),
            root
        ));
        assert!(windows_path_is_inside(
            Path::new(r"\\?\UNC\Host\Share\LinkRead"),
            Path::new(r"\\host\share")
        ));
    }

    #[test]
    fn storage_config_round_trips_and_rejects_symlinks_or_invalid_paths() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        assert_eq!(load_config(&data).unwrap(), StorageConfig::default());

        let custom = dir.path().join("custom-library");
        let cfg = StorageConfig {
            version: 1,
            mode: StorageMode::Custom,
            custom_path: Some(custom.to_string_lossy().into_owned()),
        };
        save_config(&data, &cfg).unwrap();
        assert_eq!(load_config(&data).unwrap(), cfg);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = fs::metadata(data.join("state/storage.json")).unwrap();
            assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        }

        // Relative or traversal paths are rejected.
        assert!(save_config(
            &data,
            &StorageConfig {
                version: 1,
                mode: StorageMode::Custom,
                custom_path: Some("/tmp/../escape".into()),
            }
        )
        .is_err());
        assert!(validate_target_path(Path::new("/"), &data, None).is_err());
        assert!(validate_target_path(&data, &data, None).is_err());
        assert!(validate_target_path(&data.join("state"), &data, None).is_err());
    }

    #[test]
    fn migration_copies_durable_articles_skips_duplicates_and_excludes_caches() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let default_lib = data.join("library");
        let icloud_root = dir.path().join("CloudDocs");
        fs::create_dir_all(&icloud_root).unwrap();

        make_article(
            &default_lib,
            "Video A [youtube-1-Fo8McCD9w]",
            "https://www.youtube.com/watch?v=1-Fo8McCD9w",
        );
        make_article(
            &default_lib,
            "Video B [youtube-2-OtherVid9w]",
            "https://www.youtube.com/watch?v=2-OtherVid9w",
        );
        // Save a legacy reading position in data/reading-positions.
        durable_state::save_position(
            &data,
            "https://www.youtube.com/watch?v=1-Fo8McCD9w",
            &serde_json::json!({
                "version": 1, "updatedAt": 500, "activeTab": "summary", "tabs": {}, "mindmap": null
            }),
        )
        .unwrap();

        // Pre-populate Video B in iCloud target with distinct content to ensure it is NOT overwritten.
        let icloud_lib = icloud_root.join("LinkRead");
        make_article(
            &icloud_lib,
            "Renamed B [youtube-2-OtherVid9w]",
            "https://www.youtube.com/watch?v=2-OtherVid9w",
        );
        fs::write(
            icloud_lib.join("Renamed B [youtube-2-OtherVid9w]/note.json"),
            "existing-icloud-note",
        )
        .unwrap();

        let inspection = inspect_target(
            &data,
            &default_lib,
            StorageMode::Icloud,
            None,
            Some(&icloud_root),
        )
        .unwrap();
        assert_eq!(inspection.current_article_count, 2);
        assert_eq!(inspection.target_article_count, 1);
        assert_eq!(inspection.current_position_count, 1);
        assert!(inspection.is_icloud_target);

        let (next_path, result) = switch_library(
            &data,
            &default_lib,
            StorageMode::Icloud,
            None,
            true,
            Some(&icloud_root),
        )
        .unwrap();
        assert_eq!(next_path, icloud_lib);
        assert_eq!(result.migrated_articles, 1);
        assert_eq!(result.skipped_articles, 1);
        assert_eq!(result.migrated_positions, 1);
        assert_eq!(result.status.mode, StorageMode::Icloud);
        assert!(result.status.is_in_icloud_drive);

        // Video A migrated cleanly without caches.
        let migrated_a = icloud_lib.join("Video A [youtube-1-Fo8McCD9w]");
        assert!(migrated_a.join("manifest.json").is_file());
        assert!(migrated_a.join("transcript.json").is_file());
        assert!(migrated_a.join(".reading-state.json").is_file());
        assert!(!migrated_a.join(".reader.html").exists());
        assert!(!migrated_a.join(".reader-cache.json").exists());
        assert!(!migrated_a.join(".ai-checkpoints").exists());

        // Video B in iCloud was NOT overwritten or duplicated.
        assert!(!icloud_lib.join("Video B [youtube-2-OtherVid9w]").exists());
        assert_eq!(
            fs::read_to_string(icloud_lib.join("Renamed B [youtube-2-OtherVid9w]/note.json"))
                .unwrap(),
            "existing-icloud-note"
        );

        // Old default library is preserved as backup.
        assert!(default_lib.join("Video A [youtube-1-Fo8McCD9w]/manifest.json").is_file());

        // Reading position migrated to iCloud library .reading-positions.
        let target_cache = cache_dir_for(&data, &icloud_lib);
        let pos = durable_state::load_synced_position(
            &icloud_lib,
            &data,
            &target_cache,
            false,
            "https://www.youtube.com/watch?v=1-Fo8McCD9w",
        )
        .unwrap();
        assert_eq!(pos["activeTab"], "summary");
        assert_eq!(pos["updatedAt"], 500);
        // No lock files created inside iCloud Drive!
        assert!(!icloud_lib.join(".article-state.lock").exists());
        assert!(!icloud_lib.join(".reading-positions/.state.lock").exists());
    }

    #[test]
    fn switching_without_migration_reads_existing_target_and_blocks_nested_paths() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let default_lib = data.join("library");
        make_article(
            &default_lib,
            "Local [youtube-1-Fo8McCD9w]",
            "https://www.youtube.com/watch?v=1-Fo8McCD9w",
        );

        // Nested child path must be rejected.
        let nested = default_lib.join("child");
        assert!(inspect_target(
            &data,
            &default_lib,
            StorageMode::Custom,
            Some(nested.to_str().unwrap()),
            None,
        )
        .is_err());

        let custom = dir.path().join("existing-cloud");
        make_article(
            &custom,
            "Remote [youtube-2-OtherVid9w]",
            "https://www.youtube.com/watch?v=2-OtherVid9w",
        );
        let (next_path, result) = switch_library(
            &data,
            &default_lib,
            StorageMode::Custom,
            Some(custom.to_str().unwrap()),
            false,
            None,
        )
        .unwrap();
        assert_eq!(next_path, custom);
        assert_eq!(result.migrated_articles, 0);
        assert_eq!(result.status.article_count, 1);
        assert!(!custom.join("Local [youtube-1-Fo8McCD9w]").exists());
    }
}
