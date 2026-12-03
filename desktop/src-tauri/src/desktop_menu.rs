use std::sync::Mutex;

use serde::Deserialize;
use tauri::{
    image::Image,
    menu::{
        AboutMetadata, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID,
    },
    tray::TrayIconBuilder,
    AppHandle, Emitter, EventTarget, Manager,
};

use crate::{sidecar::lock_unpoisoned, Generation};
use crate::i18n::{tr, tr_args, Language};

pub const TRAY_ID: &str = "linkread-tray";

const SETTINGS: &str = "open-settings";
const UPDATES: &str = "check-updates";
const NEW_ARTICLE: &str = "new-article";
const IMPORT_SUBTITLE: &str = "import-subtitle";
const PRINT_ARTICLE: &str = "print-article";
const NAV_HOME: &str = "nav-home";
const NAV_LIBRARY: &str = "nav-library";
const QUICK_OPEN: &str = "quick-open";
const TOGGLE_TASKS: &str = "toggle-tasks";
const TOGGLE_SIDEBAR: &str = "toggle-sidebar";

const TRAY_OPEN: &str = "tray-open";
const TRAY_NEW_ARTICLE: &str = "tray-new-article";
const TRAY_QUICK_OPEN: &str = "tray-quick-open";
const TRAY_TASKS: &str = "tray-tasks";
const TRAY_UPDATES: &str = "tray-updates";
const TRAY_SETTINGS: &str = "tray-settings";
const TRAY_VERSION: &str = "tray-version";
const TRAY_QUIT: &str = "tray-quit";

const ALL_MENU_IDS: &[&str] = &[
    SETTINGS,
    UPDATES,
    NEW_ARTICLE,
    IMPORT_SUBTITLE,
    PRINT_ARTICLE,
    NAV_HOME,
    NAV_LIBRARY,
    QUICK_OPEN,
    TOGGLE_TASKS,
    TOGGLE_SIDEBAR,
];

#[derive(Clone, Debug, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuUpdateStatus {
    /// "idle" | "checking" | "available" | "downloading" | "ready" | "installing"
    #[serde(default)]
    pub phase: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub percent: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuContextPatch {
    #[serde(default)]
    pub in_reader: Option<bool>,
    #[serde(default)]
    pub modal_open: Option<bool>,
    #[serde(default)]
    pub active_tasks: Option<u32>,
    #[serde(default)]
    pub update: Option<MenuUpdateStatus>,
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct MenuState {
    pub language: String,
    pub in_reader: bool,
    pub modal_open: bool,
    pub active_tasks: u32,
    pub update: MenuUpdateStatus,
}

#[derive(Default)]
pub struct DesktopMenuState(Mutex<MenuState>);

pub fn initial_language(data: &std::path::Path) -> String {
    if let Ok(value) = crate::durable_state::load_preferences(data) {
        if let Some(lang) = value
            .get("language")
            .and_then(|entry| entry.get("interfaceLanguage"))
            .and_then(|entry| entry.as_str())
        {
            if lang != "system" && crate::i18n::valid_language(lang) {
                return lang.to_owned();
            }
        }
    }
    system_language().to_owned()
}

fn system_language() -> &'static str {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() && trimmed != "C" && trimmed != "POSIX" {
                let code = trimmed.split(['_', '-', '.', '@']).next().unwrap_or_default();
                return if code.eq_ignore_ascii_case("zh") { "zh-CN" } else { "en" };
            }
        }
    }
    "en"
}

fn localized_label(id: &str, language: Language) -> Option<&'static str> {
    let text = match id {
        SETTINGS => "Settings…",
        UPDATES => "Check for Updates…",
        NEW_ARTICLE => "New Article…",
        IMPORT_SUBTITLE => "Import Subtitles…",
        PRINT_ARTICLE => "Print / Save PDF…",
        NAV_HOME => "Home",
        NAV_LIBRARY => "Bookshelf",
        QUICK_OPEN => "Quick Open…",
        TOGGLE_TASKS => "Task Center",
        TOGGLE_SIDEBAR => "Toggle Contents",
        _ => return None,
    };
    Some(tr(language, text))
}

pub fn update_menu_label(update: &MenuUpdateStatus, language: Language) -> String {
    let version = update
        .version
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match update.phase.as_str() {
        "ready" => match version {
            Some(v) => tr_args(language, "Upgrade to v{0} Now…", &[&v]),
            None => tr(language, "Upgrade Now…").into(),
        },
        "downloading" => match update.percent.filter(|&p| p <= 100) {
            Some(p) => tr_args(language, "Downloading Update ({0}%)…", &[&p]),
            None => tr(language, "Downloading Update…").into(),
        },
        "checking" => tr(language, "Checking for Updates…").into(),
        "installing" => tr(language, "Installing Update…").into(),
        "available" => match version {
            Some(v) => tr_args(language, "Update Available (v{0})…", &[&v]),
            None => tr(language, "Check for Updates…").into(),
        },
        _ => localized_label(UPDATES, language).unwrap().into(),
    }
}

pub fn tray_tasks_label(active_tasks: u32, language: Language) -> String {
    if active_tasks == 0 {
        tr(language, "Task Center").into()
    } else {
        tr_args(language, "Task Center ({0} active)", &[&active_tasks])
    }
}

pub fn tray_tooltip(state: &MenuState) -> String {
    let language = Some(state.language.as_str());
    let version = state
        .update
        .version
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match state.update.phase.as_str() {
        "ready" => match version {
            Some(v) => tr_args(language, "LinkRead — v{0} ready to upgrade", &[&v]),
            None => tr(language, "LinkRead — Update ready to install").into(),
        },
        "downloading" => tr(language, "LinkRead — Downloading update…").into(),
        _ if state.active_tasks > 0 => tr_args(language, "LinkRead ({0} active)", &[&state.active_tasks]),
        _ => "LinkRead".into(),
    }
}

fn build_app_menu(app: &AppHandle, state: &MenuState) -> tauri::Result<Menu<tauri::Wry>> {
    let language = Some(state.language.as_str());
    let pkg = app.package_info();
    let app_name = pkg.name.as_str();
    let version = pkg.version.to_string();
    let about_metadata = AboutMetadata {
        name: Some(app_name.to_owned()),
        version: Some(version),
        copyright: app.config().bundle.copyright.clone(),
        ..Default::default()
    };

    let nav_enabled = !state.modal_open;
    let reader_enabled = state.in_reader && !state.modal_open;
    let update_enabled = state.update.phase != "installing";

    let about_label = tr_args(language, "About {0}", &[&app_name]);
    #[cfg(target_os = "macos")]
    let hide_label = tr_args(language, "Hide {0}", &[&app_name]);
    let quit_label = tr_args(language, "Quit {0}", &[&app_name]);

    let updates = MenuItem::with_id(
        app,
        UPDATES,
        update_menu_label(&state.update, language),
        update_enabled,
        None::<&str>,
    )?;
    let settings = MenuItem::with_id(
        app,
        SETTINGS,
        localized_label(SETTINGS, language).unwrap(),
        nav_enabled,
        Some("CmdOrCtrl+,"),
    )?;
    let app_submenu = Submenu::with_items(
        app,
        app_name,
        true,
        &[
            &PredefinedMenuItem::about(app, Some(&about_label), Some(about_metadata))?,
            &updates,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::separator(app)?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::services(app, Some(tr(language, "Services")))?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::separator(app)?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::hide(app, Some(&hide_label))?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::hide_others(app, Some(tr(language, "Hide Others")))?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::show_all(app, Some(tr(language, "Show All")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some(&quit_label))?,
        ],
    )?;

    let new_article = MenuItem::with_id(
        app,
        NEW_ARTICLE,
        localized_label(NEW_ARTICLE, language).unwrap(),
        nav_enabled,
        Some("CmdOrCtrl+N"),
    )?;
    let import_subtitle = MenuItem::with_id(
        app,
        IMPORT_SUBTITLE,
        localized_label(IMPORT_SUBTITLE, language).unwrap(),
        nav_enabled,
        Some("CmdOrCtrl+O"),
    )?;
    let print_article = MenuItem::with_id(
        app,
        PRINT_ARTICLE,
        localized_label(PRINT_ARTICLE, language).unwrap(),
        reader_enabled,
        Some("CmdOrCtrl+P"),
    )?;
    let file_submenu = Submenu::with_items(
        app,
        tr(language, "File"),
        true,
        &[
            &new_article,
            &import_subtitle,
            &print_article,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(
                app,
                Some(tr(language, "Close Window")),
            )?,
        ],
    )?;

    let edit_submenu = Submenu::with_items(
        app,
        tr(language, "Edit"),
        true,
        &[
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::undo(app, Some(tr(language, "Undo")))?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::redo(app, Some(tr(language, "Redo")))?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some(tr(language, "Cut")))?,
            &PredefinedMenuItem::copy(app, Some(tr(language, "Copy")))?,
            &PredefinedMenuItem::paste(app, Some(tr(language, "Paste")))?,
            &PredefinedMenuItem::select_all(
                app,
                Some(tr(language, "Select All")),
            )?,
        ],
    )?;

    let nav_home = MenuItem::with_id(
        app,
        NAV_HOME,
        localized_label(NAV_HOME, language).unwrap(),
        nav_enabled,
        Some("CmdOrCtrl+1"),
    )?;
    let nav_library = MenuItem::with_id(
        app,
        NAV_LIBRARY,
        localized_label(NAV_LIBRARY, language).unwrap(),
        nav_enabled,
        Some("CmdOrCtrl+2"),
    )?;
    let quick_open = MenuItem::with_id(
        app,
        QUICK_OPEN,
        localized_label(QUICK_OPEN, language).unwrap(),
        true,
        Some("CmdOrCtrl+K"),
    )?;
    let toggle_tasks = MenuItem::with_id(
        app,
        TOGGLE_TASKS,
        localized_label(TOGGLE_TASKS, language).unwrap(),
        true,
        Some("CmdOrCtrl+Shift+T"),
    )?;
    let toggle_sidebar = MenuItem::with_id(
        app,
        TOGGLE_SIDEBAR,
        localized_label(TOGGLE_SIDEBAR, language).unwrap(),
        reader_enabled,
        Some("CmdOrCtrl+Backslash"),
    )?;
    let view_submenu = Submenu::with_items(
        app,
        tr(language, "View"),
        true,
        &[
            &nav_home,
            &nav_library,
            &PredefinedMenuItem::separator(app)?,
            &quick_open,
            &toggle_tasks,
            &toggle_sidebar,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::separator(app)?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::fullscreen(app, Some(tr(language, "Enter Full Screen")))?,
        ],
    )?;

    let window_submenu = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        tr(language, "Window"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(tr(language, "Minimize")))?,
            &PredefinedMenuItem::maximize(app, Some(tr(language, "Zoom")))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(
                app,
                Some(tr(language, "Close Window")),
            )?,
        ],
    )?;

    Menu::with_items(
        app,
        &[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
        ],
    )
}

fn build_tray_menu(app: &AppHandle, state: &MenuState) -> tauri::Result<Menu<tauri::Wry>> {
    let language = Some(state.language.as_str());
    let version = app.package_info().version.to_string();
    let update_enabled = state.update.phase != "installing";

    let open = MenuItem::with_id(
        app,
        TRAY_OPEN,
        tr(language, "Open LinkRead"),
        true,
        None::<&str>,
    )?;
    let new_article = MenuItem::with_id(
        app,
        TRAY_NEW_ARTICLE,
        localized_label(NEW_ARTICLE, language).unwrap(),
        true,
        None::<&str>,
    )?;
    let quick_open = MenuItem::with_id(
        app,
        TRAY_QUICK_OPEN,
        localized_label(QUICK_OPEN, language).unwrap(),
        true,
        None::<&str>,
    )?;
    let tasks = MenuItem::with_id(
        app,
        TRAY_TASKS,
        tray_tasks_label(state.active_tasks, language),
        true,
        None::<&str>,
    )?;
    let updates = MenuItem::with_id(
        app,
        TRAY_UPDATES,
        update_menu_label(&state.update, language),
        update_enabled,
        None::<&str>,
    )?;
    let settings = MenuItem::with_id(
        app,
        TRAY_SETTINGS,
        localized_label(SETTINGS, language).unwrap(),
        true,
        None::<&str>,
    )?;
    let version_item = MenuItem::with_id(
        app,
        TRAY_VERSION,
        tr_args(language, "LinkRead {0}", &[&version]),
        false,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(
        app,
        TRAY_QUIT,
        tr(language, "Quit LinkRead"),
        update_enabled,
        None::<&str>,
    )?;

    Menu::with_items(
        app,
        &[
            &open,
            &PredefinedMenuItem::separator(app)?,
            &new_article,
            &quick_open,
            &tasks,
            &PredefinedMenuItem::separator(app)?,
            &updates,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &version_item,
            &quit,
        ],
    )
}

pub fn build(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let state = MenuState {
        language: system_language().to_owned(),
        ..Default::default()
    };
    build_app_menu(app, &state)
}

pub fn setup(app: &AppHandle, language: String) -> tauri::Result<()> {
    let state = MenuState {
        language,
        ..Default::default()
    };
    {
        let menu_state = app.state::<DesktopMenuState>();
        *lock_unpoisoned(&menu_state.0) = state.clone();
    }

    let menu = build_app_menu(app, &state)?;
    let _ = app.set_menu(menu)?;

    let tray_menu = build_tray_menu(app, &state)?;
    let icon = tray_icon_image(false);
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .icon_as_template(cfg!(target_os = "macos"))
        .tooltip(tray_tooltip(&state))
        .menu(&tray_menu)
        .show_menu_on_left_click(true)
        .build(app)?;
    Ok(())
}

fn apply_app_menu_state(app: &AppHandle, state: &MenuState) -> tauri::Result<()> {
    if let Some(menu) = app.menu() {
        let nav_enabled = !state.modal_open;
        let reader_enabled = state.in_reader && !state.modal_open;
        let update_enabled = state.update.phase != "installing";
        let update_text = update_menu_label(&state.update, Some(state.language.as_str()));

        for item in menu.items()? {
            let Some(submenu) = item.as_submenu() else {
                continue;
            };
            if let Some(entry) = submenu.get(UPDATES).and_then(|e| e.as_menuitem().cloned()) {
                entry.set_text(&update_text)?;
                entry.set_enabled(update_enabled)?;
            }
            for id in [SETTINGS, NEW_ARTICLE, IMPORT_SUBTITLE, NAV_HOME, NAV_LIBRARY] {
                if let Some(entry) = submenu.get(id).and_then(|e| e.as_menuitem().cloned()) {
                    entry.set_enabled(nav_enabled)?;
                }
            }
            for id in [PRINT_ARTICLE, TOGGLE_SIDEBAR] {
                if let Some(entry) = submenu.get(id).and_then(|e| e.as_menuitem().cloned()) {
                    entry.set_enabled(reader_enabled)?;
                }
            }
        }
    }
    Ok(())
}

fn apply_tray_state(app: &AppHandle, state: &MenuState, badge_changed: bool) -> tauri::Result<()> {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tray_menu = build_tray_menu(app, state)?;
        tray.set_menu(Some(tray_menu))?;
        tray.set_tooltip(Some(tray_tooltip(state)))?;
        if badge_changed {
            let has_badge = state.update.phase == "ready";
            tray.set_icon_with_as_template(
                Some(tray_icon_image(has_badge)),
                cfg!(target_os = "macos"),
            )?;
        }
    }
    Ok(())
}

pub fn localize(app: &AppHandle, language: String) -> tauri::Result<()> {
    let state = {
        let menu_state = app.state::<DesktopMenuState>();
        let mut guard = lock_unpoisoned(&menu_state.0);
        if guard.language == language {
            return Ok(());
        }
        guard.language = language;
        guard.clone()
    };

    let menu = build_app_menu(app, &state)?;
    let _ = app.set_menu(menu)?;
    apply_tray_state(app, &state, false)?;
    Ok(())
}

pub fn sync_context(app: &AppHandle, patch: MenuContextPatch) -> tauri::Result<()> {
    let (state, badge_changed) = {
        let menu_state = app.state::<DesktopMenuState>();
        let mut guard = lock_unpoisoned(&menu_state.0);
        let prev = guard.clone();
        if let Some(in_reader) = patch.in_reader {
            guard.in_reader = in_reader;
        }
        if let Some(modal_open) = patch.modal_open {
            guard.modal_open = modal_open;
        }
        if let Some(active_tasks) = patch.active_tasks {
            guard.active_tasks = active_tasks;
        }
        if let Some(update) = patch.update {
            guard.update = update;
        }
        if *guard == prev {
            return Ok(());
        }
        let prev_badge = prev.update.phase == "ready";
        let next_badge = guard.update.phase == "ready";
        (guard.clone(), prev_badge != next_badge)
    };

    apply_app_menu_state(app, &state)?;
    apply_tray_state(app, &state, badge_changed)?;
    Ok(())
}

pub fn sync_update_status(app: &AppHandle, update: MenuUpdateStatus) {
    let _ = sync_context(
        app,
        MenuContextPatch {
            update: Some(update),
            ..Default::default()
        },
    );
}

pub fn reveal_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.show();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn dispatch(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    if ALL_MENU_IDS.contains(&id) {
        if id == UPDATES {
            reveal_main_window(app);
        }
        let _ = app.emit_to(EventTarget::webview("main"), "linkread-menu", id);
        return;
    }

    match id {
        TRAY_OPEN => {
            reveal_main_window(app);
        }
        TRAY_NEW_ARTICLE => {
            reveal_main_window(app);
            let _ = app.emit_to(EventTarget::webview("main"), "linkread-menu", NEW_ARTICLE);
        }
        TRAY_QUICK_OPEN => {
            reveal_main_window(app);
            let _ = app.emit_to(EventTarget::webview("main"), "linkread-menu", QUICK_OPEN);
        }
        TRAY_TASKS => {
            reveal_main_window(app);
            let _ = app.emit_to(EventTarget::webview("main"), "linkread-menu", TOGGLE_TASKS);
        }
        TRAY_UPDATES => {
            reveal_main_window(app);
            let _ = app.emit_to(EventTarget::webview("main"), "linkread-menu", UPDATES);
        }
        TRAY_SETTINGS => {
            reveal_main_window(app);
            let _ = app.emit_to(EventTarget::webview("main"), "linkread-menu", SETTINGS);
        }
        TRAY_QUIT => {
            if !app.state::<Generation>().updating() {
                app.exit(0);
            }
        }
        _ => {}
    }
}

fn dist_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let vx = bx - ax;
    let vy = by - ay;
    let wx = px - ax;
    let wy = py - ay;
    let len_sq = vx * vx + vy * vy;
    let t = if len_sq <= 1e-6 {
        0.0
    } else {
        ((wx * vx + wy * vy) / len_sq).clamp(0.0, 1.0)
    };
    let dx = px - (ax + t * vx);
    let dy = py - (ay + t * vy);
    (dx * dx + dy * dy).sqrt()
}

fn dist_quad_bezier(
    px: f32,
    py: f32,
    x0: f32,
    y0: f32,
    cx: f32,
    cy: f32,
    x1: f32,
    y1: f32,
) -> f32 {
    const STEPS: usize = 16;
    let mut best = f32::MAX;
    let mut prev_x = x0;
    let mut prev_y = y0;
    for step in 1..=STEPS {
        let t = step as f32 / STEPS as f32;
        let inv = 1.0 - t;
        let nx = inv * inv * x0 + 2.0 * inv * t * cx + t * t * x1;
        let ny = inv * inv * y0 + 2.0 * inv * t * cy + t * t * y1;
        let d = dist_segment(px, py, prev_x, prev_y, nx, ny);
        if d < best {
            best = d;
        }
        prev_x = nx;
        prev_y = ny;
    }
    best
}

fn book_outline_distance(px: f32, py: f32) -> f32 {
    let d1 = dist_quad_bezier(px, py, 22.0, 12.0, 14.5, 6.8, 4.8, 9.2);
    let d2 = dist_quad_bezier(px, py, 22.0, 12.0, 29.5, 6.8, 39.2, 9.2);
    let d3 = dist_quad_bezier(px, py, 22.0, 36.2, 14.5, 31.0, 4.8, 33.4);
    let d4 = dist_quad_bezier(px, py, 22.0, 36.2, 29.5, 31.0, 39.2, 33.4);
    let d5 = dist_segment(px, py, 4.8, 9.2, 4.8, 33.4);
    let d6 = dist_segment(px, py, 39.2, 9.2, 39.2, 33.4);
    let d7 = dist_segment(px, py, 22.0, 12.0, 22.0, 36.2);
    d1.min(d2).min(d3).min(d4).min(d5).min(d6).min(d7)
}

/// Renders a 44x44 (@2x Retina, scaled to 18pt by tray-icon) monochrome macOS
/// template icon matching LinkRead's open-book symbol, with an optional update dot.
pub fn tray_icon_rgba(has_update_badge: bool) -> Vec<u8> {
    const SIZE: usize = 44;
    const STROKE_HALF: f32 = 1.9;
    const DOT_X: f32 = 38.0;
    const DOT_Y: f32 = 7.0;
    const DOT_R: f32 = 4.6;
    const HALO_R: f32 = 7.0;

    let mut rgba = vec![0u8; SIZE * SIZE * 4];
    for y in 0..SIZE {
        for x in 0..SIZE {
            let mut hits = 0u32;
            for sy in 0..4 {
                for sx in 0..4 {
                    let px = x as f32 + (sx as f32 + 0.5) * 0.25;
                    let py = y as f32 + (sy as f32 + 0.5) * 0.25;
                    let in_book = book_outline_distance(px, py) <= STROKE_HALF;
                    let covered = if has_update_badge {
                        let dx = px - DOT_X;
                        let dy = py - DOT_Y;
                        let dot_dist = (dx * dx + dy * dy).sqrt();
                        if dot_dist <= DOT_R {
                            true
                        } else if dot_dist <= HALO_R {
                            false
                        } else {
                            in_book
                        }
                    } else {
                        in_book
                    };
                    if covered {
                        hits += 1;
                    }
                }
            }
            if hits > 0 {
                let offset = (y * SIZE + x) * 4;
                rgba[offset] = 0;
                rgba[offset + 1] = 0;
                rgba[offset + 2] = 0;
                rgba[offset + 3] = ((hits * 255 + 8) / 16) as u8;
            }
        }
    }
    rgba
}

fn tray_icon_image(has_update_badge: bool) -> Image<'static> {
    let rgba = tray_icon_rgba(has_update_badge);
    #[cfg(windows)]
    let rgba = {
        let mut rgba = rgba;
        for (index, pixel) in rgba.chunks_exact_mut(4).enumerate() {
            let x = index % 44;
            let y = index / 44;
            if (x as i32 - 22).pow(2) + (y as i32 - 22).pow(2) <= 22 * 22 {
                let alpha = u16::from(pixel[3]);
                for (channel, background) in pixel[..3].iter_mut().zip([35u16, 82, 150]) {
                    *channel = ((alpha * 255 + (255 - alpha) * background) / 255) as u8;
                }
                pixel[3] = 255;
            } else if pixel[3] != 0 {
                pixel[..3].copy_from_slice(&[35, 82, 150]);
            }
        }
        rgba
    };
    Image::new_owned(rgba, 44, 44)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_menu_item_has_chinese_and_english_labels() {
        for &id in ALL_MENU_IDS {
            let en = localized_label(id, Some("en")).unwrap();
            let zh = localized_label(id, Some("zh-CN")).unwrap();
            assert!(!en.is_empty(), "missing English label for {id}");
            assert!(!zh.is_empty(), "missing Chinese label for {id}");
            assert_eq!(localized_label(id, Some("fr")), Some(en));
            assert_ne!(en, zh, "label should differ between locales for {id}");
        }
    }

    #[test]
    fn update_menu_label_reflects_every_phase_in_both_languages() {
        let ready = MenuUpdateStatus {
            phase: "ready".into(),
            version: Some("0.2.0".into()),
            percent: Some(100),
        };
        assert_eq!(update_menu_label(&ready, Some("zh-CN")), "立即升级到 v0.2.0…");
        assert_eq!(update_menu_label(&ready, Some("en")), "Upgrade to v0.2.0 Now…");

        let downloading = MenuUpdateStatus {
            phase: "downloading".into(),
            version: Some("0.2.0".into()),
            percent: Some(42),
        };
        assert_eq!(update_menu_label(&downloading, Some("zh-CN")), "正在下载更新 (42%)…");
        assert_eq!(
            update_menu_label(&downloading, Some("en")),
            "Downloading Update (42%)…"
        );

        let idle = MenuUpdateStatus::default();
        assert_eq!(update_menu_label(&idle, Some("zh-CN")), "检查更新…");
        assert_eq!(update_menu_label(&idle, Some("en")), "Check for Updates…");
    }

    #[test]
    fn tray_icon_renders_valid_template_alpha_with_and_without_badge() {
        let base = tray_icon_rgba(false);
        let badged = tray_icon_rgba(true);
        assert_eq!(base.len(), 44 * 44 * 4);
        assert_eq!(badged.len(), 44 * 44 * 4);
        // Template image keeps RGB = 0 and varies only alpha.
        assert!(base.chunks_exact(4).all(|px| px[0] == 0 && px[1] == 0 && px[2] == 0));
        let base_visible = base.chunks_exact(4).filter(|px| px[3] > 0).count();
        let badged_visible = badged.chunks_exact(4).filter(|px| px[3] > 0).count();
        assert!(base_visible > 150 && base_visible < 800);
        assert!(badged_visible > base_visible);
    }

    #[test]
    fn initial_language_reads_saved_language_preference() {
        let dir = tempfile::tempdir().unwrap();
        crate::durable_state::save_preferences(
            dir.path(),
            &serde_json::json!({
                "version": 1,
                "language": {"interfaceLanguage": "en", "pageLanguage": "original"}
            }),
        )
        .unwrap();
        assert_eq!(initial_language(dir.path()), "en");

        crate::durable_state::save_preferences(
            dir.path(),
            &serde_json::json!({
                "version": 1,
                "language": {"interfaceLanguage": "zh-CN", "pageLanguage": "original"}
            }),
        )
        .unwrap();
        assert_eq!(initial_language(dir.path()), "zh-CN");
    }
}
