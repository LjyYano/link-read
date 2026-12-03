//! Enumerate locally installed font families without network access or external tools.

#[cfg(target_os = "macos")]
use std::collections::BTreeSet;

pub fn valid_font_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    !trimmed.chars().any(|ch| {
        ch.is_control()
            || matches!(
                ch,
                '<' | '>' | '{' | '}' | ';' | ':' | '"' | '\'' | '\\' | '/' | '(' | ')' | '*'
            )
    })
}

#[cfg(target_os = "macos")]
pub fn installed_font_families() -> Vec<String> {
    use std::ffi::{c_char, c_void, CStr};

    type CFArrayRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFIndex = isize;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    #[link(name = "CoreText", kind = "framework")]
    extern "C" {
        fn CTFontManagerCopyAvailableFontFamilyNames() -> CFArrayRef;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(the_array: CFArrayRef) -> CFIndex;
        fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: CFIndex) -> *const c_void;
        fn CFStringGetLength(the_string: CFStringRef) -> CFIndex;
        fn CFStringGetMaximumSizeForEncoding(length: CFIndex, encoding: u32) -> CFIndex;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: CFIndex,
            encoding: u32,
        ) -> u8;
        fn CFRelease(cf: *const c_void);
    }

    struct CfReleaseGuard(*const c_void);
    impl Drop for CfReleaseGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    let array = unsafe { CTFontManagerCopyAvailableFontFamilyNames() };
    if array.is_null() {
        return Vec::new();
    }
    let _guard = CfReleaseGuard(array);
    let count = unsafe { CFArrayGetCount(array) };
    if count <= 0 {
        return Vec::new();
    }

    let mut families = BTreeSet::new();
    for idx in 0..count {
        let cf_str = unsafe { CFArrayGetValueAtIndex(array, idx) };
        if cf_str.is_null() {
            continue;
        }
        let len = unsafe { CFStringGetLength(cf_str) };
        if len <= 0 {
            continue;
        }
        let max_bytes = unsafe { CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) };
        if max_bytes <= 0 || max_bytes > 512 {
            continue;
        }
        let mut buf = vec![0u8; (max_bytes as usize) + 1];
        let ok = unsafe {
            CFStringGetCString(
                cf_str,
                buf.as_mut_ptr() as *mut c_char,
                buf.len() as CFIndex,
                K_CF_STRING_ENCODING_UTF8,
            )
        };
        if ok == 0 {
            continue;
        }
        let Ok(cstr) = CStr::from_bytes_until_nul(&buf) else {
            continue;
        };
        let Ok(name) = cstr.to_str() else {
            continue;
        };
        let trimmed = name.trim();
        if trimmed.starts_with('.') || !valid_font_name(trimmed) {
            continue;
        }
        families.insert(trimmed.to_owned());
    }
    families.into_iter().collect()
}

#[cfg(any(windows, test))]
fn windows_font_family(label: &str) -> Option<&str> {
    let styles = [
        "regular",
        "normal",
        "bold",
        "italic",
        "oblique",
        "semibold",
        "demibold",
        "medium",
        "light",
        "semilight",
        "ultralight",
        "extralight",
        "extrabold",
        "thin",
        "heavy",
        "black",
        "variable",
    ];
    let mut family = label.trim();
    if let Some((name, suffix)) = family.rsplit_once(" (") {
        if ["TrueType)", "OpenType)", "All Res)", "Type 1)"]
            .iter()
            .any(|ending| suffix.eq_ignore_ascii_case(ending))
        {
            family = name.trim_end();
        }
    }
    while let Some((base, style)) = family.rsplit_once(' ') {
        if !styles.iter().any(|name| style.eq_ignore_ascii_case(name)) {
            break;
        }
        family = base.trim_end();
    }
    let lower = family.to_lowercase();
    let hidden_or_symbol = family.starts_with(['.', '@'])
        || lower.contains("symbol")
        || ["wingdings", "webdings"]
            .iter()
            .any(|prefix| lower.starts_with(prefix))
        || matches!(lower.as_str(), "marlett" | "mt extra" | "ms outlook");
    (!hidden_or_symbol && valid_font_name(family)).then_some(family)
}

#[cfg(windows)]
pub fn installed_font_families() -> Vec<String> {
    use std::{collections::BTreeMap, ptr};
    use windows_sys::Win32::{
        Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS},
        System::Registry::{
            RegCloseKey, RegEnumValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
            KEY_QUERY_VALUE,
        },
    };

    struct RegistryKey(HKEY);
    impl Drop for RegistryKey {
        fn drop(&mut self) {
            unsafe { RegCloseKey(self.0) };
        }
    }

    let subkey: Vec<u16> = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"
        .encode_utf16()
        .chain([0])
        .collect();
    let mut families = BTreeMap::new();
    for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        let mut key = ptr::null_mut();
        if unsafe { RegOpenKeyExW(root, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut key) }
            != ERROR_SUCCESS
        {
            continue;
        }
        let key = RegistryKey(key);
        let mut buffer = [0u16; 1024];
        for index in 0.. {
            let mut len = buffer.len() as u32;
            let status = unsafe {
                RegEnumValueW(
                    key.0,
                    index,
                    buffer.as_mut_ptr(),
                    &mut len,
                    ptr::null(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            };
            if status == ERROR_MORE_DATA {
                continue;
            }
            if status != ERROR_SUCCESS {
                break;
            }
            if let Ok(label) = String::from_utf16(&buffer[..len as usize]) {
                // Font collections register their families under one combined value name.
                let collection = label
                    .rsplit_once(" (")
                    .map_or(label.as_str(), |(name, _)| name);
                for label in collection.split(" & ") {
                    if let Some(family) = windows_font_family(label) {
                        families
                            .entry(family.to_lowercase())
                            .or_insert_with(|| family.to_owned());
                    }
                }
            }
        }
    }
    families.into_values().collect()
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn installed_font_families() -> Vec<String> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::{valid_font_name, windows_font_family};

    #[test]
    fn windows_registry_labels_resolve_to_visible_font_families() {
        assert_eq!(
            windows_font_family("Segoe UI Semibold Italic (TrueType)"),
            Some("Segoe UI")
        );
        assert_eq!(windows_font_family("Aptos Bold (OpenType)"), Some("Aptos"));
        assert_eq!(windows_font_family("冬青黑体 (TrueType)"), Some("冬青黑体"));
        assert_eq!(windows_font_family("@Hidden Vertical (TrueType)"), None);
        assert_eq!(windows_font_family("Wingdings 2 (TrueType)"), None);
        assert_eq!(windows_font_family("Segoe UI Symbol (TrueType)"), None);
    }

    #[test]
    fn valid_font_name_accepts_safe_names_and_rejects_css_metacharacters() {
        assert!(valid_font_name("PingFang SC"));
        assert!(valid_font_name("LXGW WenKai"));
        assert!(valid_font_name("Iowan Old Style"));
        assert!(!valid_font_name(""));
        assert!(!valid_font_name("   "));
        assert!(!valid_font_name("Font; } body { display: none"));
        assert!(!valid_font_name("Font</style><script>"));
        assert!(!valid_font_name(&"a".repeat(129)));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_font_enumeration_returns_sorted_safe_families() {
        let fonts = super::installed_font_families();
        assert!(
            !fonts.is_empty(),
            "macOS should expose system font families"
        );
        assert!(fonts
            .iter()
            .all(|name| !name.starts_with('.') && valid_font_name(name)));
        assert!(fonts.windows(2).all(|pair| pair[0] < pair[1]));
    }
}
