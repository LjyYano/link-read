//! Canonical video/episode links shared by preview, duplicate checks and generation.
use crate::types::{video_url, AppResult};
use tauri::Url;

fn decode_ampersands(text: &str) -> String {
    let mut chunks = text.split('&');
    let mut decoded = String::with_capacity(text.len());
    decoded.push_str(chunks.next().unwrap_or_default());
    for chunk in chunks {
        decoded.push('&');
        let remainder = chunk.split_once(';').and_then(|(entity, remainder)| {
            ["amp", "#38", "#x26"]
                .iter()
                .any(|name| entity.eq_ignore_ascii_case(name))
                .then_some(remainder)
        });
        decoded.push_str(remainder.unwrap_or(chunk));
    }
    decoded
}

fn find_url_end(rest: &str) -> usize {
    let stop = |c: char| c.is_whitespace() || "<>\"[]【】「」".contains(c);
    let mut len = rest.find(stop).unwrap_or(rest.len());
    let lower = rest.to_ascii_lowercase();
    if lower.starts_with("https://podcasts.apple.com/") && rest[len..].starts_with(|c| "[]【】「」".contains(c)) {
        // Apple Podcasts show slugs can contain CJK brackets like /podcast/【商业】/id123?i=456.
        // Only extend across brackets when followed by /id<digits>.
        let slug_stop = |c: char| c.is_whitespace() || "<>\"".contains(c);
        let extended_len = rest.find(slug_stop).unwrap_or(rest.len());
        let candidate = &rest[..extended_len];
        if let Some(after_podcast) = candidate.split_once("/podcast/").map(|(_, tail)| tail) {
            if let Some(id_pos) = after_podcast.find("/id") {
                let after_id = &after_podcast[id_pos + 3..];
                let digits_len = after_id.bytes().take_while(|b| b.is_ascii_digit()).count();
                if digits_len > 0 && after_id[digits_len..].starts_with(['?', '#']) {
                    // Stop after the query/fragment at normal delimiters.
                    let query_start = (candidate.len() - after_id.len()) + digits_len;
                    let query_end = query_start + rest[query_start..].find(stop).unwrap_or(rest.len() - query_start);
                    len = query_end;
                }
            }
        }
    }
    len
}

fn pasted_url(source: &str) -> Result<String, String> {
    let mut text = String::new();
    let mut chars = source.trim().chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            while chars.peek() == Some(&'\\') {
                chars.next();
            }
            if chars.peek().is_some_and(|c| ":/?.=&_#%-".contains(*c)) {
                continue;
            }
        }
        text.push(c);
    }
    let text = decode_ampersands(&text);
    let lower = text.to_ascii_lowercase();
    let mut values = Vec::<String>::new();
    let mut cursor = 0;
    while cursor < text.len() {
        let Some(offset) = lower[cursor..].find("http") else {
            break;
        };
        let start = cursor + offset;
        if !lower[start..].starts_with("https://") && !lower[start..].starts_with("http://") {
            cursor = start + 4;
            continue;
        }
        let rest = &text[start..];
        let len = find_url_end(rest);
        let found = rest[..len]
            .trim_end_matches(|c: char| ").,;!，。；！）'".contains(c))
            .to_owned();
        if !values.contains(&found) {
            values.push(found);
        }
        cursor = start + len;
    }
    if values.len() > 1 {
        return Err("Paste one video or podcast episode link at a time".into());
    }
    Ok(values.pop().unwrap_or(text))
}

fn id(value: &str, prefix: &str, length: usize) -> bool {
    value.len() == length
        && value.starts_with(prefix)
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || (prefix.is_empty() && (c == b'_' || c == b'-')))
}

fn podcast_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 20
        && !value.starts_with('0')
        && value.bytes().all(|c| c.is_ascii_digit())
}

fn clean_path_segments(path: &str) -> Option<Vec<&str>> {
    let trimmed = path.strip_prefix('/').unwrap_or(path);
    let trimmed = trimmed.strip_suffix('/').unwrap_or(trimmed);
    if trimmed.is_empty() {
        return Some(Vec::new());
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.iter().any(|segment| segment.is_empty()) {
        return None;
    }
    Some(parts)
}

pub fn canonical(source: &str) -> Result<Url, String> {
    let message = "Paste an HTTPS link to a YouTube or Bilibili video, or an Apple Podcasts episode";
    let text = pasted_url(source)?;
    let u = Url::parse(&text).map_err(|_| message.to_owned())?;
    if u.scheme() != "https"
        || !u.username().is_empty()
        || u.password().is_some()
        || u.port().is_some()
    {
        return Err(message.into());
    }
    // Url normalizes an explicit :443 away. Reject explicit ports consistently.
    let authority = text
        .split("://")
        .nth(1)
        .unwrap_or("")
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    if authority.is_empty() || authority.contains(':') || authority.contains('@') {
        return Err(message.into());
    }
    let Some(parts) = clean_path_segments(u.path()) else {
        return Err(message.into());
    };
    let values = |name: &str| -> Vec<String> {
        u.query_pairs()
            .filter(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
            .collect()
    };
    let host = u.host_str().unwrap_or("");
    let target = if ["bilibili.com", "www.bilibili.com", "m.bilibili.com"].contains(&host) {
        let ids = values("bvid");
        let bvid = if parts.len() == 2 && parts[0] == "video" {
            if !ids.is_empty() && (ids.len() != 1 || ids[0] != parts[1]) {
                return Err("Conflicting video IDs".into());
            }
            parts[1].to_owned()
        } else if (parts == ["list", "watchlater"] || parts == ["medialist", "play", "watchlater"])
            && ids.len() == 1
        {
            ids[0].clone()
        } else {
            return Err(message.into());
        };
        let pages = values("p");
        let page = pages.first().map(String::as_str).unwrap_or("1");
        let number = page.parse::<u32>().unwrap_or(0);
        if !id(&bvid, "BV", 12)
            || pages.len() > 1
            || page.len() > 4
            || !page.bytes().all(|x| x.is_ascii_digit())
            || !(1..=1000).contains(&number)
        {
            return Err("Invalid Bilibili video ID or part number".into());
        }
        format!("https://www.bilibili.com/video/{bvid}?p={number}")
    } else if ["b23.tv", "www.b23.tv"].contains(&host) {
        if parts.len() != 1
            || parts[0].is_empty()
            || parts[0].len() > 64
            || !parts[0]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(message.into());
        }
        format!("https://b23.tv/{}", parts[0])
    } else if [
        "youtube.com",
        "www.youtube.com",
        "m.youtube.com",
        "music.youtube.com",
        "youtu.be",
        "www.youtu.be",
    ]
    .contains(&host)
    {
        let ids = values("v");
        let video = if ["youtu.be", "www.youtu.be"].contains(&host) && parts.len() == 1 {
            parts[0]
        } else if parts.len() == 1 && parts[0] == "watch" && ids.len() == 1 {
            &ids[0]
        } else if parts.len() == 2 && ["shorts", "embed", "live"].contains(&parts[0]) {
            parts[1]
        } else {
            return Err(message.into());
        };
        if !id(video, "", 11) {
            return Err(message.into());
        }
        format!("https://www.youtube.com/watch?v={video}")
    } else if host == "podcasts.apple.com" {
        // Url removes dot segments; reject them in the original pasted path first.
        let authority_path = text
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or("")
            .split(['?', '#'])
            .next()
            .unwrap_or("");
        let raw_path = authority_path
            .find('/')
            .map(|start| &authority_path[start..])
            .unwrap_or("");
        if raw_path.split('/').any(|segment| {
            let dots = segment.to_ascii_lowercase().replace("%2e", ".");
            dots == "." || dots == ".."
        }) {
            return Err("Invalid Apple Podcasts link".into());
        }
        let segments = parts;
        let (country, rest) = if segments.first() == Some(&"podcast") {
            ("us".to_owned(), &segments[..])
        } else if segments
            .first()
            .is_some_and(|s| s.len() == 2 && s.bytes().all(|c| c.is_ascii_alphabetic()))
        {
            (segments[0].to_ascii_lowercase(), &segments[1..])
        } else {
            return Err(message.into());
        };
        let episodes = values("i");
        if !(rest.len() == 2 || rest.len() == 3)
            || rest[0] != "podcast"
            || rest.iter().any(|s| s.is_empty())
            || episodes.len() != 1
            || !podcast_id(&episodes[0])
        {
            return Err("Copy an Apple Podcasts episode link that includes its episode ID (i=)".into());
        }
        let show_id = rest.last().and_then(|s| s.strip_prefix("id")).unwrap_or("");
        if !podcast_id(show_id) {
            return Err(message.into());
        }
        format!(
            "https://podcasts.apple.com/{country}/podcast/id{show_id}?i={}",
            episodes[0]
        )
    } else {
        return Err(message.into());
    };
    Url::parse(&target).map_err(|_| message.to_owned())
}

pub fn openable_video_url(source: &str) -> AppResult<String> {
    let mut url = video_url(source)?;
    let youtube = url.host_str() == Some("www.youtube.com");
    if !youtube && url.host_str() != Some("www.bilibili.com") {
        return Ok(url.to_string());
    }
    // Read the seek value from the input URL before the paste parser trims punctuation.
    let source = source.trim();
    if source.chars().any(char::is_whitespace) {
        return Ok(url.to_string());
    }
    let Ok(input) = Url::parse(source) else {
        return Ok(url.to_string());
    };
    let mut times = input.query_pairs().filter(|(key, _)| key == "t");
    let Some((_, time)) = times.next() else {
        return Ok(url.to_string());
    };
    let digits = time.strip_suffix('s').unwrap_or(&time);
    if times.next().is_some() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return Ok(url.to_string());
    }
    let Ok(seconds) = digits.parse::<u32>() else {
        return Ok(url.to_string());
    };
    if seconds > 0 {
        if !youtube && !input.query_pairs().any(|(key, _)| key == "p") {
            url.set_query(None);
        }
        let mut time = seconds.to_string();
        if youtube {
            time.push('s');
        }
        url.query_pairs_mut().append_pair("t", &time);
    }
    Ok(url.to_string())
}

pub fn source_key(source: &str) -> Option<String> {
    let url = canonical(source).ok()?;
    let host = url.host_str()?;
    let query_value = |name: &str| {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    if host == "www.youtube.com" {
        let video = query_value("v")?;
        return Some(format!("youtube-{video}"));
    }
    if host == "www.bilibili.com" {
        let bvid = url.path().strip_prefix("/video/")?;
        if bvid.is_empty() || bvid.contains('/') {
            return None;
        }
        let part = query_value("p").unwrap_or_else(|| "1".into());
        return Some(format!("bilibili-{bvid}-p{part}"));
    }
    if host == "podcasts.apple.com" {
        let show_id = url
            .path()
            .trim_matches('/')
            .split('/')
            .last()?
            .strip_prefix("id")?;
        let episode_id = query_value("i")?;
        return Some(format!("apple-podcasts-{show_id}-{episode_id}"));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_matches_shared_link_cases() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/video_links.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let actual = canonical(case["input"].as_str().unwrap())
                .ok()
                .map(|u| u.to_string());
            assert_eq!(actual.as_deref(), case["output"].as_str(), "{}", case["input"]);
        }
    }

    #[test]
    fn browser_links_keep_video_seek_times_and_explicit_parts() {
        for (source, expected) in [
            ("https://www.youtube.com/watch?v=1-Fo8McCD9w&t=394s", "https://www.youtube.com/watch?v=1-Fo8McCD9w&t=394s"),
            ("https://youtu.be/1-Fo8McCD9w?t=394&feature=share", "https://www.youtube.com/watch?v=1-Fo8McCD9w&t=394s"),
            ("https://www.bilibili.com/video/BV1H4sJ6XEF5/?t=394", "https://www.bilibili.com/video/BV1H4sJ6XEF5?t=394"),
            ("https://www.bilibili.com/video/BV1H4sJ6XEF5/?p=2&t=394", "https://www.bilibili.com/video/BV1H4sJ6XEF5?p=2&t=394"),
        ] {
            assert_eq!(openable_video_url(source).unwrap(), expected);
            assert!(!video_url(source).unwrap().query_pairs().any(|(key, _)| key == "t"));
        }
    }

    #[test]
    fn browser_links_drop_invalid_or_unsupported_seek_times() {
        let youtube = "https://www.youtube.com/watch?v=1-Fo8McCD9w";
        for time in ["", "0", "-394", "+394", "3.94", "3m", "394!", "3\t94", "394ss", "394s&t=5",
                     "4294967296", "%20", "javascript%3Aalert(1)", "394s%26next%3Dexample.com"] {
            assert_eq!(openable_video_url(&format!("{youtube}&t={time}")).unwrap(), youtube, "{time}");
        }
        let bilibili = "https://www.bilibili.com/video/BV1H4sJ6XEF5?p=2";
        assert_eq!(openable_video_url(&format!("{bilibili}&t=394.0")).unwrap(), bilibili);
        let apple = "https://podcasts.apple.com/us/podcast/id1603392589?i=1000757475500";
        assert_eq!(openable_video_url(&format!("{apple}&t=394")).unwrap(), apple);
        assert!(openable_video_url("https://example.com/watch?v=1-Fo8McCD9w&t=394s").is_err());
    }
}
