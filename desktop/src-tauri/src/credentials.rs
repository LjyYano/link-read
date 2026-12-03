//! LinkRead API Token storage: a user-private file in the application data directory.
//! New tokens are never written to Keychain. A previous Keychain entry is migrated once.
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use crate::platform::{
    create_private_dir, create_regular_file, has_private_file_permissions, is_reparse_metadata,
    is_symlink_or_reparse, open_regular_read, replace_file, set_private_file_permissions,
};

const MAX_TOKEN_BYTES: usize = 8192;
static LEGACY_KEYCHAIN_CHECKED: AtomicBool = AtomicBool::new(false);

fn path(data: &Path) -> PathBuf {
    data.join("api-token")
}

fn keychain_marker(data: &Path) -> PathBuf {
    data.join(".keychain-migrated")
}

fn ensure_private_dir(dir: &Path, message: &str) -> Result<(), String> {
    create_private_dir(dir).map_err(|_| message.to_owned())
}

fn verify_file(target: &Path, label: &str) -> Result<bool, String> {
    match fs::symlink_metadata(target) {
        Ok(metadata) if metadata.file_type().is_file() && !is_reparse_metadata(&metadata) => {
            // Never accept a secret file accessible to other local users.
            if !has_private_file_permissions(&metadata) {
                return Err(format!(
                    "The {label} file permissions are unsafe. Check the app data folder"
                ));
            }
            if metadata.len() > MAX_TOKEN_BYTES as u64 {
                return Err(format!("The {label} file is too large"));
            }
            Ok(true)
        }
        Ok(_) => Err(format!("The {label} storage path is not a regular file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(format!("Could not read the local {label} file")),
    }
}

fn read_secret_file(target: &Path, label: &str) -> Result<Option<String>, String> {
    #[cfg(windows)]
    if target.ancestors().skip(1).any(is_symlink_or_reparse) {
        return Err(format!("The {label} configuration folder is unavailable"));
    }
    if !verify_file(target, label)? {
        return Ok(None);
    }
    let file =
        open_regular_read(target).map_err(|_| format!("Could not read the local {label}"))?;
    let meta = file
        .metadata()
        .map_err(|_| format!("Could not read the local {label}"))?;
    if !has_private_file_permissions(&meta) || meta.len() > MAX_TOKEN_BYTES as u64 {
        return Err(format!("The {label} storage path is invalid or too large"));
    }
    let mut bytes = Vec::new();
    file.take(MAX_TOKEN_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| format!("Could not read the local {label}"))?;
    if bytes.len() > MAX_TOKEN_BYTES {
        return Err(format!("The {label} cannot exceed {MAX_TOKEN_BYTES} bytes"));
    }
    let text = String::from_utf8(bytes).map_err(|_| format!("The {label} file is not valid UTF-8"))?;
    Ok((!text.is_empty()).then_some(text))
}

fn mark_keychain_migrated(data: &Path) {
    LEGACY_KEYCHAIN_CHECKED.store(true, Ordering::Relaxed);
    if !data.is_dir() || is_symlink_or_reparse(data.as_ref()) {
        return;
    }
    let marker = keychain_marker(data);
    if is_symlink_or_reparse(marker.as_ref()) || marker.exists() {
        return;
    }
    if let Ok(mut file) = create_regular_file(&marker, 0o600) {
        let _ = file.write_all(b"1\n");
    }
}

pub fn load(data: &Path) -> Result<Option<String>, String> {
    let target = path(data);
    if let Some(secret) = read_secret_file(&target, "API Token")? {
        return Ok(Some(secret));
    }
    if keychain_marker(data).is_file() || LEGACY_KEYCHAIN_CHECKED.load(Ordering::Relaxed) {
        return Ok(None);
    }
    // Existing users of the first API implementation have a saved Keychain
    // entry. Migrate it to the app-private file, sync to disk, then delete that entry.
    // Keychain is never used to save new credentials.
    if let Ok(Some(secret)) = crate::keychain::load() {
        store(data, &secret)?;
        let _ = crate::keychain::delete();
        mark_keychain_migrated(data);
        return Ok(Some(secret));
    }
    mark_keychain_migrated(data);
    Ok(None)
}

pub fn store(data: &Path, secret: &str) -> Result<(), String> {
    if secret.is_empty() || secret.len() > MAX_TOKEN_BYTES || secret.chars().any(char::is_control) {
        return Err("The token is empty, over 8192 bytes, or contains control characters".into());
    }
    ensure_private_dir(data, "Could not create the app data folder")?;
    let target = path(data);
    // Do not overwrite symlinks or other untrusted file types.
    verify_file(&target, "API Token")?;
    let mut temporary = tempfile::NamedTempFile::new_in(data)
        .map_err(|_| "Could not create the temporary Token file".to_owned())?;
    set_private_file_permissions(temporary.as_file())
        .map_err(|_| "Could not set the Token file permissions".to_owned())?;
    temporary
        .write_all(secret.as_bytes())
        .map_err(|_| "Could not save the API token".to_owned())?;
    temporary
        .flush()
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|_| "Could not save the API token".to_owned())?;
    let temporary = temporary.into_temp_path();
    replace_file(&temporary, &target)
        .map_err(|_| "Could not publish the API Token file".to_owned())?;
    Ok(())
}

pub fn delete(data: &Path) -> Result<(), String> {
    let target = path(data);
    if verify_file(&target, "API Token")? {
        fs::remove_file(&target).map_err(|_| "Could not delete the API Token file".to_owned())?;
    }
    // Clean up any unmigrated legacy credential as well.
    let _ = crate::keychain::delete();
    mark_keychain_migrated(data);
    Ok(())
}

// A separate namespace: ASR never implicitly inherits the chat API key.
pub fn load_asr(data: &Path) -> Result<Option<String>, String> {
    let directory = data.join("asr");
    if is_symlink_or_reparse(directory.as_ref()) {
        return Err("The speech configuration folder is unavailable".into());
    }
    read_secret_file(&path(&directory), "ASR Token")
}

pub fn store_asr(data: &Path, token: &str) -> Result<(), String> {
    let directory = data.join("asr");
    ensure_private_dir(data, "Could not create the app data folder")?;
    ensure_private_dir(&directory, "The speech configuration folder is unavailable")?;
    store(&directory, token)
}

pub fn delete_asr(data: &Path) -> Result<(), String> {
    let directory = data.join("asr");
    if is_symlink_or_reparse(directory.as_ref()) {
        return Err("The speech configuration folder is unavailable".into());
    }
    let target = path(&directory);
    if verify_file(&target, "ASR Token")? {
        fs::remove_file(target).map_err(|_| "Could not clear the ASR Token".to_owned())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn asr_credential_never_implicitly_reads_or_clears_chat_token() {
        let dir = tempfile::tempdir().unwrap();
        store(dir.path(), "chat-secret").unwrap();
        assert_eq!(load_asr(dir.path()).unwrap(), None);
        store_asr(dir.path(), "speech-secret").unwrap();
        assert_eq!(load_asr(dir.path()).unwrap(), Some("speech-secret".into()));
        assert_eq!(load(dir.path()).unwrap(), Some("chat-secret".into()));
        delete_asr(dir.path()).unwrap();
        assert_eq!(load_asr(dir.path()).unwrap(), None);
        assert_eq!(load(dir.path()).unwrap(), Some("chat-secret".into()));
    }

    #[test]
    fn private_file_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        store(&data, "s3cret-test").unwrap();
        assert_eq!(load(&data).unwrap(), Some("s3cret-test".to_owned()));
        #[cfg(unix)]
        {
            let metadata = fs::metadata(path(&data)).unwrap();
            assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
            assert_eq!(
                fs::metadata(&data).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        store(&data, "replacement-token").unwrap();
        assert_eq!(load(&data).unwrap(), Some("replacement-token".to_owned()));
        delete(&data).unwrap();
        assert!(!path(&data).exists());
    }

    #[test]
    fn reject_symlink_to_unrelated_file_and_oversized_tokens() {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            let outside = dir.path().join("other.txt");
            fs::write(&outside, "private").unwrap();
            std::os::unix::fs::symlink(&outside, path(dir.path())).unwrap();
            assert!(store(dir.path(), "secret").is_err());
            assert!(load(dir.path()).is_err());
            assert_eq!(fs::read_to_string(&outside).unwrap(), "private");
        }

        // Oversized api-token or asr token is rejected safely.
        let asr_dir = dir.path().join("asr");
        fs::create_dir_all(&asr_dir).unwrap();
        let big = path(&asr_dir);
        fs::write(&big, "x".repeat(MAX_TOKEN_BYTES + 1)).unwrap();
        set_private_file_permissions(&fs::File::open(&big).unwrap()).unwrap();
        assert!(load_asr(dir.path()).is_err());
    }
}
