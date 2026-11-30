//! Interface text the Rust shell shows itself: menus, tray labels, dialog titles, file filters.
//!
//! English is the source text; each other language is a table keyed by it. A language without a
//! table falls back to English, so adding one to the React catalog needs no change here.
//! Diagnostics sent to the React interface are not translated here: they are emitted in English
//! and translated by `desktop/src/locales`.

use std::fmt::Display;

/// The interface language the frontend selected ("en", "zh-CN", …), when it selected one.
pub type Language<'a> = Option<&'a str>;

fn table(language: Language) -> Option<&'static [(&'static str, &'static str)]> {
    match language {
        Some("zh-CN") => Some(&ZH_CN),
        _ => None,
    }
}

pub fn valid_language(code: &str) -> bool {
    code.len() <= 35
        && code.split('-').all(|part| {
            !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
}

/// `text` in `language`: the source text unless that language translates it.
pub fn tr<'a>(language: Language, text: &'a str) -> &'a str {
    table(language)
        .and_then(|entries| entries.iter().find(|(key, _)| *key == text))
        .map_or(text, |(_, value)| value)
}

/// Like [`tr`] for a template whose `{0}`, `{1}` stand for `arguments`.
pub fn tr_args(language: Language, template: &str, arguments: &[&dyn Display]) -> String {
    let mut text = tr(language, template).to_owned();
    for (index, argument) in arguments.iter().enumerate() {
        text = text.replace(&format!("{{{index}}}"), &argument.to_string());
    }
    text
}

const ZH_CN: &[(&str, &str)] = &[
    ("About {0}", "关于 {0}"),
    ("Bookshelf", "书架"),
    ("Check for Updates…", "检查更新…"),
    ("Checking for Updates…", "正在检查更新…"),
    ("Choose YouTube cookies file", "选择 YouTube Cookie 文件"),
    ("Choose executable", "选择可执行程序"),
    ("Choose library folder", "选择资料库保存文件夹"),
    ("Choose the FFmpeg executable", "选择 FFmpeg 可执行程序"),
    ("Close Window", "关闭窗口"),
    ("Cookies text file", "Cookie 文本文件"),
    ("Could not read this article. Refresh the shelf.", "无法读取这篇文章，请刷新书架。"),
    ("Copy", "复制"),
    ("Cut", "剪切"),
    ("Downloading Update ({0}%)…", "正在下载更新 ({0}%)…"),
    ("Downloading Update…", "正在下载更新…"),
    ("Edit", "编辑"),
    ("Enter Full Screen", "进入全屏幕"),
    ("Export", "导出"),
    ("Export subtitles", "导出字幕"),
    ("File", "文件"),
    ("Hide Others", "隐藏其他"),
    ("Hide {0}", "隐藏 {0}"),
    ("Home", "首页"),
    ("Import Subtitles…", "导入字幕…"),
    ("Import subtitles", "导入字幕文件"),
    ("Installing Update…", "正在安装更新…"),
    ("LinkRead ({0} active)", "LinkRead（{0} 个进行中任务）"),
    ("LinkRead {0}", "版本 {0}"),
    ("LinkRead — Downloading update…", "LinkRead — 正在后台下载更新…"),
    ("LinkRead — Update ready to install", "LinkRead — 更新已下载就绪"),
    ("LinkRead — v{0} ready to upgrade", "LinkRead — v{0} 已下载就绪，点击立即升级"),
    ("Minimize", "最小化"),
    ("New Article…", "新建文章…"),
    ("Open LinkRead", "打开 LinkRead"),
    ("Paste", "粘贴"),
    ("Print / Save PDF…", "打印 / 存储为 PDF…"),
    ("Quick Open…", "快速打开…"),
    ("Quit LinkRead", "退出 LinkRead"),
    ("Quit {0}", "退出 {0}"),
    ("Redo", "重做"),
    ("Select All", "全选"),
    ("Services", "服务"),
    ("Settings…", "设置…"),
    ("Show All", "全部显示"),
    ("Subtitle files", "字幕文件"),
    ("Task Center", "任务中心"),
    ("Task Center ({0} active)", "任务中心（{0} 个进行中）"),
    ("Toggle Contents Sidebar", "切换目录侧栏"),
    ("Undo", "撤销"),
    ("Update Available (v{0})…", "发现新版本 v{0}…"),
    ("Upgrade Now…", "立即升级…"),
    ("Upgrade to v{0} Now…", "立即升级到 v{0}…"),
    ("View", "显示"),
    ("Window", "窗口"),
    ("Zoom", "缩放"),
];

#[cfg(test)]
mod tests {
    use super::*;

    fn slots(text: &str) -> Vec<&str> {
        text.split('{').skip(1).map(|part| part.split('}').next().unwrap()).collect()
    }

    #[test]
    fn every_translation_keeps_the_placeholders_of_its_source() {
        assert!(!ZH_CN.is_empty());
        for (english, chinese) in ZH_CN {
            assert_eq!(slots(english), slots(chinese), "{english}");
        }
    }

    #[test]
    fn languages_without_a_table_show_the_source_text() {
        assert_eq!(tr(None, "Home"), "Home");
        assert_eq!(tr(Some("ja"), "Home"), "Home");
        assert_eq!(tr(Some("zh-CN"), "Home"), "首页");
        assert_eq!(tr(Some("zh-CN"), "Not in the table"), "Not in the table");
        assert_eq!(tr(Some("zh-Hant"), "Home"), "Home");
        assert!(valid_language("fr-CA"));
        assert!(!valid_language(""));
    }

    #[test]
    fn templates_fill_their_arguments_in_the_translated_order() {
        assert_eq!(tr_args(Some("zh-CN"), "About {0}", &[&"LinkRead"]), "关于 LinkRead");
        assert_eq!(tr_args(None, "About {0}", &[&"LinkRead"]), "About LinkRead");
    }
}
