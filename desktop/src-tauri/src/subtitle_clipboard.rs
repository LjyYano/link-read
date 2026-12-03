use std::{
    io::Write,
    path::{Path, PathBuf},
};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use tauri::Url;

use crate::platform::create_private_dir;
use crate::{subtitle_file, AppResult};

pub const MAX_SUBTITLE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Default, Serialize)]
pub struct ClipboardSubtitles {
    paths: Vec<PathBuf>,
    text: String,
}

fn file_path(value: &str) -> Option<PathBuf> {
    let url = Url::parse(value).ok()?;
    if url.scheme() != "file" || url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    let path = url.to_file_path().ok()?;
    #[cfg(target_os = "macos")]
    if url.path().starts_with("/.file/id=") {
        use objc2_foundation::{NSString, NSURL};

        // Finder may put an inode-based file reference on the pasteboard.
        // Foundation resolves it to a path with the actual name and extension.
        let reference = NSURL::URLWithString(&NSString::from_str(value))?;
        let resolved = reference.filePathURL()?.path()?;
        let path = PathBuf::from(resolved.to_string());
        return (path.is_absolute() && !path.starts_with("/.file")).then_some(path);
    }
    Some(path)
}

pub fn resolve_path(value: &str) -> AppResult<PathBuf> {
    let path = if value
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:"))
    {
        file_path(value).unwrap_or_default()
    } else {
        PathBuf::from(value)
    };
    subtitle_file(&path)?;
    Ok(path)
}

#[cfg(target_os = "macos")]
pub fn read() -> AppResult<ClipboardSubtitles> {
    use objc2_app_kit::NSPasteboard;
    read_pasteboard(&NSPasteboard::generalPasteboard())
}

#[cfg(target_os = "macos")]
fn read_pasteboard(board: &objc2_app_kit::NSPasteboard) -> AppResult<ClipboardSubtitles> {
    use objc2_app_kit::{NSPasteboardTypeFileURL, NSPasteboardTypeString};

    // Both are exported, immutable AppKit type identifiers. Read the board
    // on the main thread, only in response to an explicit paste.
    let (file_type, text_type) = unsafe { (NSPasteboardTypeFileURL, NSPasteboardTypeString) };
    let mut paths = Vec::new();
    if let Some(items) = board.pasteboardItems() {
        for item in items.iter() {
            if let Some(url) = item.stringForType(file_type) {
                let path = file_path(&url.to_string()).ok_or_else(|| "Could not read the subtitle file on the clipboard".to_owned())?;
                paths.push(path);
                if paths.len() == 2 { break; }
            }
        }
    }
    if !paths.is_empty() { return Ok(ClipboardSubtitles { paths, text: String::new() }); }
    let text = match board.stringForType(text_type) {
        Some(value) if value.length() <= MAX_SUBTITLE_BYTES => {
            let text = value.to_string();
            if text.len() > MAX_SUBTITLE_BYTES {
                return Err(size_error());
            }
            text
        }
        Some(_) => return Err(size_error()),
        None => String::new(),
    };
    Ok(ClipboardSubtitles { paths, text })
}

#[cfg(windows)]
pub fn read() -> AppResult<ClipboardSubtitles> {
    use std::{ffi::OsString, mem::size_of, os::windows::ffi::OsStringExt, ptr, slice};
    use windows_sys::Win32::{
        Foundation::HGLOBAL,
        System::{
            DataExchange::{
                CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
            },
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        },
        UI::Shell::DragQueryFileW,
    };

    const CF_UNICODETEXT: u32 = 13;
    const CF_HDROP: u32 = 15;
    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe { CloseClipboard() };
        }
    }
    struct LockedText(HGLOBAL);
    impl Drop for LockedText {
        fn drop(&mut self) {
            unsafe { GlobalUnlock(self.0) };
        }
    }

    if unsafe { OpenClipboard(ptr::null_mut()) } == 0 {
        return Err("Could not open the Windows clipboard. Try pasting again.".into());
    }
    let _clipboard = ClipboardGuard;
    let mut paths = Vec::new();
    if unsafe { IsClipboardFormatAvailable(CF_HDROP) } != 0 {
        let files = unsafe { GetClipboardData(CF_HDROP) };
        if files.is_null() {
            return Err("Could not read the subtitle files on the clipboard".into());
        }
        let count = unsafe { DragQueryFileW(files, u32::MAX, ptr::null_mut(), 0) };
        for index in 0..count {
            let len = unsafe { DragQueryFileW(files, index, ptr::null_mut(), 0) };
            if len == 0 || len > 32767 {
                continue;
            }
            let mut buffer = vec![0u16; len as usize + 1];
            let copied = unsafe { DragQueryFileW(files, index, buffer.as_mut_ptr(), len + 1) };
            if copied != len {
                continue;
            }
            let path = PathBuf::from(OsString::from_wide(&buffer[..copied as usize]));
            if path.is_absolute()
                && path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(crate::types::supported_subtitle_extension)
            {
                paths.push(path);
                if paths.len() == 2 {
                    break;
                }
            }
        }
    }
    if !paths.is_empty() || unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) } == 0 {
        return Ok(ClipboardSubtitles {
            paths,
            text: String::new(),
        });
    }
    let text_handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
    if text_handle.is_null() {
        return Err("Could not read the subtitle text on the clipboard".into());
    }
    let size = unsafe { GlobalSize(text_handle) } / size_of::<u16>();
    let buffer = unsafe { GlobalLock(text_handle) }.cast::<u16>();
    if buffer.is_null() {
        return Err("Could not read the subtitle text on the clipboard".into());
    }
    let _text = LockedText(text_handle);
    // The clipboard owns the buffer. Read up to its NUL terminator and at most
    // one UTF-16 code unit beyond the UTF-8 byte limit.
    let units = unsafe { slice::from_raw_parts(buffer, size.min(MAX_SUBTITLE_BYTES + 1)) };
    let end = units.iter().position(|&unit| unit == 0).ok_or_else(|| {
        if size > MAX_SUBTITLE_BYTES {
            size_error()
        } else {
            "The clipboard text has an invalid format".into()
        }
    })?;
    let text =
        String::from_utf16(&units[..end]).map_err(|_| "The clipboard text is not valid Unicode")?;
    if text.len() > MAX_SUBTITLE_BYTES {
        return Err(size_error());
    }
    Ok(ClipboardSubtitles { paths, text })
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn read() -> AppResult<ClipboardSubtitles> {
    Ok(ClipboardSubtitles::default())
}

pub fn size_error() -> String {
    "Pasted subtitles exceed 16 MB".to_owned()
}

pub fn stage(data: &Path, name: &str, text: &str) -> AppResult<(NamedTempFile, PathBuf)> {
    if text.len() > MAX_SUBTITLE_BYTES { return Err(size_error()); }
    let path = Path::new(name);
    let extension = path.extension().and_then(|value| value.to_str()).unwrap_or_default();
    if path.file_name() != Some(path.as_os_str()) || name.len() > 240
        || name.chars().any(|c| c.is_control() || c == '\\')
        || !matches!(extension.to_ascii_lowercase().as_str(), "srt" | "vtt" | "json")
    {
        return Err("Choose an SRT, VTT, or JSON subtitle file".into());
    }
    let folder = data.join("subtitle-imports");
    let archive = folder.join(format!("{:x}", Sha256::digest(text.as_bytes())));
    let io_error = || "Could not save the pasted subtitles".to_owned();
    create_private_dir(&folder)
        .and_then(|()| create_private_dir(&archive))
        .map_err(|_| io_error())?;
    let mut temporary = tempfile::Builder::new()
        .suffix(&format!(".{extension}"))
        .tempfile_in(&archive)
        .map_err(|_| io_error())?;
    temporary
        .write_all(text.as_bytes())
        .map_err(|_| io_error())?;
    Ok((temporary, archive.join(name)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn staged_files_keep_the_name_and_exact_bytes_for_validation() {
        let data = tempfile::tempdir().unwrap();
        let content = "\u{feff}WEBVTT\r\n\r\n00:00.000 --> 00:01.000\r\n字幕\r\n";
        let (draft, destination) = stage(data.path(), "访谈 VTT.VTT", content).unwrap();
        assert_eq!(destination.file_name().unwrap(), "访谈 VTT.VTT");
        assert_eq!(draft.path().extension().unwrap(), "VTT");
        assert_eq!(fs::read(draft.path()).unwrap(), content.as_bytes());
        assert!(!destination.exists());
        let temporary_path = draft.path().to_owned();
        drop(draft);
        assert!(!temporary_path.exists());
        assert!(stage(data.path(), "../external.srt", content).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn pasteboard_preserves_a_file_url_before_its_text_representation() {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypeString};
        use objc2_foundation::NSString;

        // A private pasteboard leaves the user's system clipboard untouched.
        let board = NSPasteboard::pasteboardWithUniqueName();
        let (file_type, text_type) = unsafe { (NSPasteboardTypeFileURL, NSPasteboardTypeString) };
        board.clearContents();
        assert!(board.setString_forType(&NSString::from_str("file:///tmp/Interview%20A.srt"), file_type));
        assert!(board.setString_forType(&NSString::from_str("Interview A.srt"), text_type));
        let paste = read_pasteboard(&board).unwrap();
        assert_eq!(paste.paths, [PathBuf::from("/tmp/Interview A.srt")]);
        assert!(paste.text.is_empty());
        board.clearContents();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn finder_reference_resolves_to_an_existing_subtitle_with_its_original_name() {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypeString};
        use objc2_foundation::{NSString, NSURL};

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("英文字幕 P2.srt");
        fs::write(&path, "1\n00:00:00,000 --> 00:00:01,000\nSubtitle\n").unwrap();
        let path = path.canonicalize().unwrap();
        let file_url = NSURL::fileURLWithPath(&NSString::from_str(path.to_str().unwrap()));
        let reference = file_url.fileReferenceURL().unwrap().absoluteString().unwrap();
        let reference_url = reference.to_string();
        assert!(Url::parse(&reference_url).unwrap().path().starts_with("/.file/id="));

        let board = NSPasteboard::pasteboardWithUniqueName();
        let (file_type, text_type) = unsafe { (NSPasteboardTypeFileURL, NSPasteboardTypeString) };
        assert!(board.setString_forType(&reference, file_type));
        assert!(board.setString_forType(&NSString::from_str("英文字幕 P2.srt"), text_type));
        let paste = read_pasteboard(&board).unwrap();
        assert_eq!(paste.paths, [path.clone()]);
        assert_eq!(resolve_path(&reference_url).unwrap(), path);
        board.clearContents();
    }
}
