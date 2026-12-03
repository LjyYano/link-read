use std::{
    io::Read,
    path::{Component, Path, PathBuf},
};

use percent_encoding::percent_decode_str;
use sha2::{Digest, Sha256};
use tauri::http;

use crate::{
    platform::{is_symlink_or_reparse, open_regular_read},
    reader,
    types::{preview_id, AppResult},
    Locations,
};

const MAX_READER_HTML_BYTES: u64 = 64 * 1024 * 1024;
const MAX_COVER_BYTES: u64 = 5 * 1024 * 1024;

/// Reader pages stay offline: scripts and styles are inline, and the only image
/// sources besides inline data are the cover CDNs the library window already trusts.
pub const READER_CONTENT_SECURITY_POLICY: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https://i.ytimg.com https://*.hdslb.com https://*.mzstatic.com; base-uri 'none'; form-action 'none'";

pub fn article_file(library: &Path, id: &str) -> AppResult<PathBuf> {
    let mut components = Path::new(id).components();
    if id.starts_with('.')
        || (cfg!(windows) && (id.contains(':') || id.ends_with(['.', ' '])))
        || !matches!(components.next(), Some(Component::Normal(name)) if name == id)
        || components.next().is_some()
    {
        return Err("Invalid article ID".into());
    }
    let folder = library.join(id);
    if is_symlink_or_reparse(library.as_ref())
        || !library.is_dir()
        || is_symlink_or_reparse(folder.as_ref())
        || !folder.is_dir()
    {
        return Err("Could not find this generated article".into());
    }
    let manifest = folder.join("manifest.json");
    let legacy = folder.join("article.html");
    if is_symlink_or_reparse(manifest.as_ref()) || is_symlink_or_reparse(legacy.as_ref()) {
        return Err("Could not find this generated article".into());
    }
    if manifest.is_file() {
        return Ok(manifest);
    }
    if legacy.is_file() {
        return Ok(legacy);
    }
    Err("Could not find this generated article".into())
}

pub fn reader_cache_dir(cache_dir: &Path, id: &str) -> PathBuf {
    let hash = format!("{:x}", Sha256::digest(id.as_bytes()));
    cache_dir.join("readers").join(hash)
}

#[cfg(test)]
pub fn rendered_article_file(library: &Path, id: &str) -> AppResult<PathBuf> {
    rendered_article_file_with_cache(library, None, id)
}

pub fn rendered_article_file_with_cache(
    library: &Path,
    cache_dir: Option<&Path>,
    id: &str,
) -> AppResult<PathBuf> {
    let marker = article_file(library, id)?;
    if let Some(cache) = cache_dir {
        let readers_root = cache.join("readers");
        let folder = reader_cache_dir(cache, id);
        let cached = folder.join("reader.html");
        if is_symlink_or_reparse(cache.as_ref())
            || is_symlink_or_reparse(readers_root.as_ref())
            || is_symlink_or_reparse(folder.as_ref())
            || is_symlink_or_reparse(cached.as_ref())
        {
            return Err("The reading cache path is unavailable".into());
        }
        if cached.is_file() {
            return Ok(cached);
        }
    }
    let rendered = marker.with_file_name(".reader.html");
    if is_symlink_or_reparse(rendered.as_ref()) {
        return Err("The reading cache path is unavailable".into());
    }
    if rendered.is_file() {
        return Ok(rendered);
    }
    let legacy = marker.with_file_name("article.html");
    if is_symlink_or_reparse(legacy.as_ref()) {
        return Err("Could not find this generated article".into());
    }
    if legacy.is_file() {
        return Ok(legacy);
    }
    Err("Could not find this generated article".into())
}

pub fn transcript_preview_file_with_cache(
    library: &Path,
    cache_dir: Option<&Path>,
    id: &str,
) -> AppResult<PathBuf> {
    preview_id(id)?;
    if let Some(cache) = cache_dir {
        let root = cache.join(".transcript-previews");
        let folder = root.join(id);
        let file = folder.join("preview.html");
        if !is_symlink_or_reparse(cache.as_ref())
            && !is_symlink_or_reparse(root.as_ref())
            && !is_symlink_or_reparse(folder.as_ref())
            && !is_symlink_or_reparse(file.as_ref())
            && file.is_file()
        {
            return Ok(file);
        }
    }
    let root = library.join(".transcript-previews");
    let folder = root.join(id);
    let file = folder.join("preview.html");
    if is_symlink_or_reparse(root.as_ref())
        || is_symlink_or_reparse(folder.as_ref())
        || is_symlink_or_reparse(file.as_ref())
        || !file.is_file()
    {
        return Err("Could not find the saved transcript preview".into());
    }
    Ok(file)
}

pub fn saved_transcript_file(library: &Path, id: &str) -> AppResult<PathBuf> {
    let path = article_file(library, id)?.with_file_name("transcript.json");
    if is_symlink_or_reparse(path.as_ref()) || !path.is_file() {
        return Err(
            "Could not find this article's original subtitles. Import the file again".into(),
        );
    }
    Ok(path)
}

fn read_bounded_utf8(path: &Path, limit: u64) -> Option<String> {
    let file = open_regular_read(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len().min(64 * 1024) as usize);
    file.take(limit + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > limit {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn article_cover_file(library: &Path, id: &str) -> Option<(Vec<u8>, &'static str)> {
    const CANDIDATES: &[(&str, &str)] = &[
        ("cover.jpg", "image/jpeg"),
        ("cover.png", "image/png"),
        ("cover.webp", "image/webp"),
        ("cover.gif", "image/gif"),
    ];
    let article = article_file(library, id).ok()?;
    let folder = article.parent()?;
    for &(name, mime) in CANDIDATES {
        let path = folder.join(name);
        let Ok(file) = open_regular_read(&path) else {
            continue;
        };
        let Ok(meta) = file.metadata() else { continue };
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_COVER_BYTES {
            continue;
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        if file.take(MAX_COVER_BYTES + 1).read_to_end(&mut bytes).is_ok()
            && !bytes.is_empty()
            && (bytes.len() as u64) <= MAX_COVER_BYTES
        {
            return Some((bytes, mime));
        }
    }
    None
}

fn cover_response(library: &Path, id: &str) -> http::Response<Vec<u8>> {
    match article_cover_file(library, id) {
        Some((bytes, mime)) => http::Response::builder()
            .status(http::StatusCode::OK)
            .header(http::header::CONTENT_TYPE, mime)
            .header(http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(
                http::header::CACHE_CONTROL,
                "private, max-age=31536000, immutable",
            )
            .body(bytes)
            .expect("valid cover response"),
        None => http::Response::builder()
            .status(http::StatusCode::NOT_FOUND)
            .header(http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(http::header::CACHE_CONTROL, "no-store")
            .body(Vec::new())
            .expect("valid missing cover response"),
    }
}

pub fn preview_response(locations: &Locations, uri: &http::Uri) -> http::Response<Vec<u8>> {
    let library = locations.library();
    let cache_dir = locations.cache_dir();
    let decoded = percent_decode_str(uri.path().trim_start_matches('/'))
        .decode_utf8()
        .ok()
        .filter(|_| uri.host() == Some("localhost"));
    if let Some(id) = decoded.as_deref().and_then(|path| path.strip_prefix("cover/")) {
        return cover_response(&library, id);
    }
    let html = decoded
        .and_then(|id| match id.strip_prefix("preview/") {
            Some(preview) => transcript_preview_file_with_cache(&library, Some(&cache_dir), preview)
                .ok()
                .map(|path| (path, None)),
            None => {
                let marker = article_file(&library, &id).ok()?;
                let html_path = rendered_article_file_with_cache(&library, Some(&cache_dir), &id).ok()?;
                Some((html_path, Some(marker)))
            }
        })
        .and_then(|(path, marker)| {
            read_bounded_utf8(&path, MAX_READER_HTML_BYTES).map(|html| match marker {
                Some(archive_marker) => reader::with_takeaways(html, &archive_marker),
                None => html,
            })
        });
    let (status, html) = match html {
        Some(html) => (http::StatusCode::OK, preview_document(html)),
        None => {
            let language = locations.language();
            let message = crate::i18n::tr(
                Some(&language),
                "Could not read this article. Refresh the shelf.",
            );
            (
                http::StatusCode::NOT_FOUND,
                format!("<!doctype html><html lang={language}><meta charset=utf-8><p>{message}</p>"),
            )
        }
    };
    http::Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            http::header::CONTENT_SECURITY_POLICY,
            READER_CONTENT_SECURITY_POLICY,
        )
        .header(http::header::CACHE_CONTROL, "no-store")
        .body(html.into_bytes())
        .expect("valid preview response")
}

pub fn preview_document(mut html: String) -> String {
    // A bundled script can contain an earlier </body> in a JavaScript string.
    if let Some(end) = html.rfind("</body>") {
        html.insert_str(end, include_str!("preview.html"));
    }
    html
}
