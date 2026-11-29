use std::{
    fs::{self, DirBuilder},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};

use crate::{sidecar::lock_unpoisoned, AppResult, Generation, Locations};

const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_PACKAGE_BYTES: u64 = 512 * 1024 * 1024;
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateReleaseInfo {
    pub current_version: String,
    pub version: String,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub size_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStartupInfo {
    pub current_version: String,
    pub configured: bool,
    pub ready_update: Option<UpdateReleaseInfo>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
}

#[derive(Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum UpdateCheck {
    Unconfigured {
        current_version: String,
    },
    Current {
        current_version: String,
    },
    Available {
        current_version: String,
        version: String,
        notes: Option<String>,
        pub_date: Option<String>,
    },
    Ready {
        current_version: String,
        version: String,
        notes: Option<String>,
        pub_date: Option<String>,
        size_bytes: Option<u64>,
    },
}

#[derive(Clone)]
struct ReadyUpdate {
    update: Update,
    cache_path: PathBuf,
    size_bytes: u64,
}

#[derive(Default)]
struct UpdateRuntime {
    checking: bool,
    downloading: Option<String>,
    installing: Option<String>,
    available: Option<Update>,
    ready: Option<ReadyUpdate>,
}

#[derive(Default)]
pub struct AppUpdates(Mutex<UpdateRuntime>);

struct CheckGuard<'a>(&'a AppUpdates);
impl Drop for CheckGuard<'_> {
    fn drop(&mut self) {
        lock_unpoisoned(&self.0 .0).checking = false;
    }
}

struct DownloadGuard<'a>(&'a AppUpdates);
impl Drop for DownloadGuard<'_> {
    fn drop(&mut self) {
        lock_unpoisoned(&self.0 .0).downloading = None;
    }
}

struct InstallGuard<'a>(&'a AppUpdates);
impl Drop for InstallGuard<'_> {
    fn drop(&mut self) {
        lock_unpoisoned(&self.0 .0).installing = None;
    }
}

fn format_pub_date(update: &Update) -> Option<String> {
    update.date.map(|dt| {
        format!(
            "{:04}-{:02}-{:02}",
            dt.year(),
            u8::from(dt.month()),
            dt.day()
        )
    })
}

fn clean_notes(notes: Option<&String>) -> Option<String> {
    notes
        .map(|text| text.trim())
        .filter(|text| !text.is_empty())
        .map(|text| {
            const MAX_CHARS: usize = 8000;
            if text.chars().count() > MAX_CHARS {
                let clipped: String = text.chars().take(MAX_CHARS).collect();
                format!("{clipped}…")
            } else {
                text.to_owned()
            }
        })
}

fn release_info(current_version: String, update: &Update, size_bytes: Option<u64>) -> UpdateReleaseInfo {
    UpdateReleaseInfo {
        current_version,
        version: update.version.clone(),
        notes: clean_notes(update.body.as_ref()),
        pub_date: format_pub_date(update),
        size_bytes,
    }
}

fn updates_cache_root(data: &Path) -> PathBuf {
    data.join("cache").join("updates")
}

pub fn safe_version_dir_name(version: &str) -> AppResult<String> {
    let trimmed = version.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
    {
        return Err("update_cache_invalid".into());
    }
    Ok(trimmed.to_owned())
}

fn ensure_private_dir(path: &Path) -> io::Result<()> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "symlink"));
        }
        if meta.file_type().is_dir() {
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
            return Ok(());
        }
        return Err(io::Error::new(io::ErrorKind::AlreadyExists, "not a directory"));
    }
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    Ok(())
}

fn atomic_write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "symlink"));
        }
    }
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no parent"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    file.write_all(bytes)?;
    file.flush()?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn read_regular_limited(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > limit {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid file"));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "file too large"));
    }
    Ok(bytes)
}

fn cache_verified_update(
    data: &Path,
    version: &str,
    raw_json: &serde_json::Value,
    package_bytes: &[u8],
) -> AppResult<PathBuf> {
    let dir_name = safe_version_dir_name(version)?;
    let root = updates_cache_root(data);
    ensure_private_dir(&root).map_err(|_| "update_cache_failed".to_owned())?;

    let target_dir = root.join(&dir_name);
    ensure_private_dir(&target_dir).map_err(|_| "update_cache_failed".to_owned())?;

    let package_path = target_dir.join("package.bin");
    let manifest_path = target_dir.join("manifest.json");
    let manifest_bytes =
        serde_json::to_vec(raw_json).map_err(|_| "update_cache_failed".to_owned())?;

    // Write package first, then commit via manifest.json so partial downloads are ignored.
    atomic_write_private(&package_path, package_bytes)
        .map_err(|_| "update_cache_failed".to_owned())?;
    atomic_write_private(&manifest_path, &manifest_bytes)
        .map_err(|_| "update_cache_failed".to_owned())?;

    cleanup_cache_except(&root, Some(&dir_name));
    Ok(package_path)
}

fn cleanup_cache_except(root: &Path, keep: Option<&str>) {
    let Ok(meta) = fs::symlink_metadata(root) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if let Some(keep_name) = keep {
            if name.to_str() == Some(keep_name) {
                continue;
            }
        }
        let path = entry.path();
        if let Ok(entry_meta) = fs::symlink_metadata(&path) {
            if entry_meta.file_type().is_dir() {
                let _ = fs::remove_dir_all(&path);
            } else {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

fn build_updater(app: &AppHandle) -> AppResult<tauri_plugin_updater::Updater> {
    app.updater_builder()
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| client.https_only(true).connect_timeout(CONNECT_TIMEOUT))
        .build()
        .map_err(|_| "update_check_failed".to_owned())
}

fn restore_cached_update(app: &AppHandle, data: &Path) -> Option<ReadyUpdate> {
    if !app.config().plugins.0.contains_key("updater") {
        return None;
    }
    let updater = build_updater(app).ok()?;
    let root = updates_cache_root(data);
    let meta = fs::symlink_metadata(&root).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
        return None;
    }
    let entries = fs::read_dir(&root).ok()?;
    let mut best: Option<(String, ReadyUpdate)> = None;

    for entry in entries.flatten() {
        let dir_path = entry.path();
        let Ok(entry_meta) = fs::symlink_metadata(&dir_path) else {
            continue;
        };
        if entry_meta.file_type().is_symlink() || !entry_meta.file_type().is_dir() {
            let _ = fs::remove_file(&dir_path);
            continue;
        }
        let manifest_path = dir_path.join("manifest.json");
        let package_path = dir_path.join("package.bin");
        let restored = (|| -> Option<ReadyUpdate> {
            let manifest_bytes = read_regular_limited(&manifest_path, MAX_MANIFEST_BYTES).ok()?;
            let raw_json: serde_json::Value = serde_json::from_slice(&manifest_bytes).ok()?;
            let update = updater.restore_update(raw_json).ok()??;
            let expected_dir = safe_version_dir_name(&update.version).ok()?;
            if entry.file_name().to_str() != Some(expected_dir.as_str()) {
                return None;
            }
            let package_bytes = read_regular_limited(&package_path, MAX_PACKAGE_BYTES).ok()?;
            update.verify(&package_bytes).ok()?;
            Some(ReadyUpdate {
                size_bytes: package_bytes.len() as u64,
                update,
                cache_path: package_path,
            })
        })();

        match restored {
            Some(candidate) => {
                let keep_candidate = match &best {
                    None => true,
                    Some((_, current)) => compare_semver(&candidate.update.version, &current.update.version)
                        .is_gt(),
                };
                if keep_candidate {
                    best = Some((entry.file_name().to_string_lossy().into_owned(), candidate));
                }
            }
            None => {
                let _ = fs::remove_dir_all(&dir_path);
            }
        }
    }

    if let Some((keep_name, ready)) = best {
        cleanup_cache_except(&root, Some(&keep_name));
        Some(ready)
    } else {
        None
    }
}

fn compare_semver(a: &str, b: &str) -> std::cmp::Ordering {
    fn parse_parts(raw: &str) -> Vec<u64> {
        raw.trim_start_matches('v')
            .split(['.', '-', '+'])
            .take(3)
            .map(|part| part.parse::<u64>().unwrap_or(0))
            .collect()
    }
    parse_parts(a).cmp(&parse_parts(b))
}

fn cache_file_exists(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_file())
        .unwrap_or(false)
}

fn classify_download_error(error: &UpdaterError) -> &'static str {
    match error {
        UpdaterError::SignatureUtf8(_)
        | UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::MissingSignedVersion
        | UpdaterError::SignedVersionMismatch { .. } => "update_verify_failed",
        _ => "update_download_failed",
    }
}

fn classify_install_error(error: &UpdaterError) -> &'static str {
    match error {
        UpdaterError::SignatureUtf8(_)
        | UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::MissingSignedVersion
        | UpdaterError::SignedVersionMismatch { .. } => "update_verify_failed",
        _ => "update_install_failed",
    }
}

#[cfg(target_os = "macos")]
fn notify_menu_phase(app: &AppHandle, phase: &str, version: Option<&str>, percent: Option<u8>) {
    crate::desktop_menu::sync_update_status(
        app,
        crate::desktop_menu::MenuUpdateStatus {
            phase: phase.to_owned(),
            version: version.map(str::to_owned),
            percent,
        },
    );
}

#[cfg(not(target_os = "macos"))]
fn notify_menu_phase(_app: &AppHandle, _phase: &str, _version: Option<&str>, _percent: Option<u8>) {}

#[tauri::command]
pub async fn get_app_update_info(
    app: AppHandle,
    updates: State<'_, AppUpdates>,
    locations: State<'_, Locations>,
) -> AppResult<UpdateStartupInfo> {
    let current_version = app.package_info().version.to_string();
    let configured = app.config().plugins.0.contains_key("updater");
    if !configured {
        return Ok(UpdateStartupInfo {
            current_version,
            configured: false,
            ready_update: None,
        });
    }

    {
        let runtime = lock_unpoisoned(&updates.0);
        if let Some(ready) = runtime.ready.as_ref() {
            if cache_file_exists(&ready.cache_path) {
                return Ok(UpdateStartupInfo {
                    current_version: current_version.clone(),
                    configured: true,
                    ready_update: Some(release_info(
                        current_version,
                        &ready.update,
                        Some(ready.size_bytes),
                    )),
                });
            }
        }
    }

    let app_clone = app.clone();
    let data = locations.data.clone();
    let restored = tokio::task::spawn_blocking(move || restore_cached_update(&app_clone, &data))
        .await
        .ok()
        .flatten();

    let ready_update = if let Some(ready) = restored {
        let info = release_info(current_version.clone(), &ready.update, Some(ready.size_bytes));
        let mut runtime = lock_unpoisoned(&updates.0);
        if runtime.ready.is_none() && runtime.downloading.is_none() && runtime.installing.is_none() {
            runtime.ready = Some(ready);
            drop(runtime);
            notify_menu_phase(&app, "ready", Some(&info.version), Some(100));
        }
        Some(info)
    } else {
        None
    };

    Ok(UpdateStartupInfo {
        current_version,
        configured: true,
        ready_update,
    })
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    updates: State<'_, AppUpdates>,
    locations: State<'_, Locations>,
) -> AppResult<UpdateCheck> {
    let current_version = app.package_info().version.to_string();
    if !app.config().plugins.0.contains_key("updater") {
        return Ok(UpdateCheck::Unconfigured { current_version });
    }

    {
        let mut runtime = lock_unpoisoned(&updates.0);
        if runtime.checking || runtime.installing.is_some() {
            return Err("update_busy".into());
        }
        runtime.checking = true;
    }
    let _guard = CheckGuard(&updates);

    let updater = build_updater(&app)?;
    let checked = tokio::time::timeout(CHECK_TIMEOUT, updater.check())
        .await
        .map_err(|_| "update_check_timeout".to_owned())?
        .map_err(|_| "update_check_failed".to_owned())?;

    let mut runtime = lock_unpoisoned(&updates.0);
    match checked {
        Some(update) => {
            if let Some(ready) = runtime.ready.as_ref() {
                if ready.update.version == update.version && cache_file_exists(&ready.cache_path) {
                    let info =
                        release_info(current_version, &ready.update, Some(ready.size_bytes));
                    return Ok(UpdateCheck::Ready {
                        current_version: info.current_version,
                        version: info.version,
                        notes: info.notes,
                        pub_date: info.pub_date,
                        size_bytes: info.size_bytes,
                    });
                }
            }
            let result = UpdateCheck::Available {
                current_version,
                version: update.version.clone(),
                notes: clean_notes(update.body.as_ref()),
                pub_date: format_pub_date(&update),
            };
            runtime.available = Some(update);
            Ok(result)
        }
        None => {
            runtime.available = None;
            runtime.ready = None;
            drop(runtime);
            let root = updates_cache_root(&locations.data);
            cleanup_cache_except(&root, None);
            Ok(UpdateCheck::Current { current_version })
        }
    }
}

#[tauri::command]
pub async fn download_app_update(
    app: AppHandle,
    updates: State<'_, AppUpdates>,
    locations: State<'_, Locations>,
    version: String,
    progress: Channel<UpdateDownloadProgress>,
) -> AppResult<UpdateReleaseInfo> {
    let current_version = app.package_info().version.to_string();
    let mut update = {
        let mut runtime = lock_unpoisoned(&updates.0);
        if runtime.installing.is_some() || runtime.downloading.is_some() {
            return Err("update_busy".into());
        }
        if let Some(ready) = runtime.ready.as_ref() {
            if ready.update.version == version && cache_file_exists(&ready.cache_path) {
                let info = release_info(current_version, &ready.update, Some(ready.size_bytes));
                let _ = progress.send(UpdateDownloadProgress {
                    downloaded_bytes: ready.size_bytes,
                    total_bytes: Some(ready.size_bytes),
                    percent: Some(100),
                });
                return Ok(info);
            }
        }
        let candidate = runtime
            .available
            .as_ref()
            .filter(|candidate| candidate.version == version)
            .ok_or_else(|| "update_not_available".to_owned())?
            .clone();
        runtime.downloading = Some(version.clone());
        candidate
    };
    let _guard = DownloadGuard(&updates);

    update.timeout = Some(DOWNLOAD_TIMEOUT);
    notify_menu_phase(&app, "downloading", Some(&version), Some(0));

    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut last_menu_percent: Option<u8> = Some(0);

    let bytes = update
        .download(
            |chunk_len, content_length| {
                downloaded = downloaded.saturating_add(chunk_len as u64);
                let percent = content_length
                    .filter(|&total| total > 0)
                    .map(|total| ((downloaded.saturating_mul(100)) / total).min(100) as u8);
                let now = Instant::now();
                if now.duration_since(last_emit) >= Duration::from_millis(120)
                    || percent == Some(100)
                {
                    last_emit = now;
                    let _ = progress.send(UpdateDownloadProgress {
                        downloaded_bytes: downloaded,
                        total_bytes: content_length,
                        percent,
                    });
                    if let Some(p) = percent {
                        if last_menu_percent.is_none_or(|prev| p >= prev.saturating_add(5) || p == 100)
                        {
                            last_menu_percent = Some(p);
                            notify_menu_phase(&app, "downloading", Some(&version), Some(p));
                        }
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|error| {
            notify_menu_phase(&app, "available", Some(&version), None);
            classify_download_error(&error).to_owned()
        })?;

    let size_bytes = bytes.len() as u64;
    let _ = progress.send(UpdateDownloadProgress {
        downloaded_bytes: size_bytes,
        total_bytes: Some(size_bytes),
        percent: Some(100),
    });

    let data = locations.data.clone();
    let version_for_cache = update.version.clone();
    let raw_json = update.raw_json.clone();
    let cache_path = tokio::task::spawn_blocking(move || {
        cache_verified_update(&data, &version_for_cache, &raw_json, &bytes)
    })
    .await
    .map_err(|_| {
        notify_menu_phase(&app, "available", Some(&version), None);
        "update_cache_failed".to_owned()
    })?
    .map_err(|error| {
        notify_menu_phase(&app, "available", Some(&version), None);
        error
    })?;

    let info = release_info(current_version, &update, Some(size_bytes));
    {
        let mut runtime = lock_unpoisoned(&updates.0);
        runtime.available = None;
        runtime.ready = Some(ReadyUpdate {
            update,
            cache_path,
            size_bytes,
        });
    }
    notify_menu_phase(&app, "ready", Some(&info.version), Some(100));
    Ok(info)
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    updates: State<'_, AppUpdates>,
    generation: State<'_, Generation>,
    locations: State<'_, Locations>,
    version: String,
) -> AppResult<()> {
    let ready = {
        let mut runtime = lock_unpoisoned(&updates.0);
        if runtime.installing.is_some() || runtime.downloading.is_some() {
            return Err("update_busy".into());
        }
        let candidate = runtime
            .ready
            .as_ref()
            .filter(|ready| ready.update.version == version)
            .ok_or_else(|| "update_not_ready".to_owned())?
            .clone();
        runtime.installing = Some(version.clone());
        candidate
    };
    let _guard = InstallGuard(&updates);

    let _installing = generation.begin_update()?;
    notify_menu_phase(&app, "installing", Some(&version), None);

    let cache_path = ready.cache_path.clone();
    let bytes = tokio::task::spawn_blocking(move || read_regular_limited(&cache_path, MAX_PACKAGE_BYTES))
        .await
        .map_err(|_| {
            notify_menu_phase(&app, "ready", Some(&version), Some(100));
            "update_install_failed".to_owned()
        })?
        .map_err(|_| {
            lock_unpoisoned(&updates.0).ready = None;
            notify_menu_phase(&app, "idle", None, None);
            "update_not_ready".to_owned()
        })?;

    let update = ready.update.clone();
    let install_result =
        tauri::async_runtime::spawn_blocking(move || update.install(bytes)).await;

    match install_result {
        Ok(Ok(())) => {
            lock_unpoisoned(&updates.0).ready = None;
            let root = updates_cache_root(&locations.data);
            cleanup_cache_except(&root, None);
            app.request_restart();
            Ok(())
        }
        Ok(Err(error)) => {
            let code = classify_install_error(&error);
            if code == "update_verify_failed" {
                lock_unpoisoned(&updates.0).ready = None;
                let root = updates_cache_root(&locations.data);
                cleanup_cache_except(&root, None);
                notify_menu_phase(&app, "idle", None, None);
            } else {
                notify_menu_phase(&app, "ready", Some(&version), Some(100));
            }
            Err(code.to_owned())
        }
        Err(_) => {
            notify_menu_phase(&app, "ready", Some(&version), Some(100));
            Err("update_install_failed".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_version_dir_name_rejects_traversal_and_special_chars() {
        assert_eq!(safe_version_dir_name("0.2.0").unwrap(), "0.2.0");
        assert_eq!(
            safe_version_dir_name("1.2.3-beta.1+build42").unwrap(),
            "1.2.3-beta.1+build42"
        );
        for bad in ["", "   ", ".", "..", "../0.2.0", "0.2.0/evil", "0.2.0\\evil", "a b"] {
            assert!(safe_version_dir_name(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn cache_verified_update_writes_private_files_and_prunes_old_versions() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();

        let p1 = cache_verified_update(
            data,
            "0.2.0",
            &serde_json::json!({"version": "0.2.0"}),
            b"pkg-0.2.0",
        )
        .unwrap();
        assert_eq!(fs::read(&p1).unwrap(), b"pkg-0.2.0");
        assert_eq!(fs::metadata(&p1).unwrap().permissions().mode() & 0o777, 0o600);
        let manifest_1 = p1.with_file_name("manifest.json");
        assert_eq!(
            fs::metadata(&manifest_1).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let p2 = cache_verified_update(
            data,
            "0.3.0",
            &serde_json::json!({"version": "0.3.0"}),
            b"pkg-0.3.0",
        )
        .unwrap();
        assert!(p2.is_file());
        assert!(!p1.exists(), "older cached version should be pruned");
    }

    #[test]
    fn cache_refuses_symlink_root_and_symlink_package() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(data.join("cache")).unwrap();
        std::os::unix::fs::symlink(&outside, data.join("cache/updates")).unwrap();

        assert!(cache_verified_update(
            &data,
            "0.2.0",
            &serde_json::json!({"version": "0.2.0"}),
            b"payload",
        )
        .is_err());
        assert!(fs::read_dir(&outside).unwrap().next().is_none());
    }

    #[test]
    fn clean_notes_trims_and_bounds_length() {
        assert_eq!(clean_notes(None), None);
        assert_eq!(clean_notes(Some(&"   \n\t  ".into())), None);
        assert_eq!(
            clean_notes(Some(&"  - Fix crash\n".into())),
            Some("- Fix crash".into())
        );
        let huge = "a".repeat(9000);
        let clipped = clean_notes(Some(&huge)).unwrap();
        assert!(clipped.ends_with('…'));
        assert_eq!(clipped.chars().count(), 8001);
    }
}
