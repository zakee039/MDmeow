//! `settings.toml` — the single settings file.
//!
//! Windows portable mode stores it next to the versioned EXE. Installed bundles
//! (Windows MSI, Linux packages/AppImage, macOS app bundles) store it under the
//! platform user config directory. External edits are picked up live by `watch()`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::portable;

pub const SETTINGS_CHANGED_EVENT: &str = "settings-changed";

/// (size, mtime-millis) — a cheap change signature for `settings.toml`.
pub type Signature = (u64, u128);
pub type LastWrite = Arc<Mutex<Option<Signature>>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub maximized: bool,
    /// 0/1 = legacy logical coordinates, 2 = physical outer-frame position.
    pub geometry_version: u8,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            width: 900.0,
            height: 680.0,
            x: None,
            y: None,
            maximized: false,
            geometry_version: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ShortcutSettings {
    pub new_tab: String,
    pub open: String,
    pub save: String,
    pub save_as: String,
    pub close_tab: String,
    pub toggle_source: String,
    pub find: String,
    pub replace: String,
    pub highlight: String,
    pub new_paragraph: String,
    pub settings: String,
}

impl Default for ShortcutSettings {
    fn default() -> Self {
        Self {
            new_tab: "Mod+N".to_string(),
            open: "Mod+O".to_string(),
            save: "Mod+S".to_string(),
            save_as: "Mod+Shift+S".to_string(),
            close_tab: "Mod+W".to_string(),
            toggle_source: "Mod+/".to_string(),
            find: "Mod+F".to_string(),
            replace: "Mod+H".to_string(),
            highlight: "Mod+Alt+H".to_string(),
            new_paragraph: "Mod+Enter".to_string(),
            settings: "Mod+,".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    // --- hand-editable preferences ---
    /// UI language: "system" (OS locale) | "en" | "de" | "ja" | "zh-CN"
    pub language: String,
    pub spellcheck: bool,
    /// Bullet-list marker written on save: "*", "-" or "+".
    pub list_marker: String,
    /// Show the full file path (not just the file name) in the editor header.
    pub show_path: bool,
    /// Reopen the previous session's tabs on startup.
    pub open_last_session: bool,
    /// Keep the tab bar visible even when only one file is open.
    pub always_show_tabbar: bool,
    /// WYSIWYG editor font family ("" = built-in default).
    pub editor_font: String,
    /// Base editor font size in px (headings scale from this).
    pub editor_font_size: u16,
    /// Markdown source-view font family ("" = built-in monospace).
    pub source_font: String,
    pub source_font_size: u16,
    /// Alternate row tint in Markdown source / Code mode.
    pub code_alternate_rows: bool,
    /// Visually wrap long source lines without modifying file contents.
    pub code_line_wrap: bool,
    /// Background colour used for alternating rows in Code mode.
    pub code_alternate_row_color: String,
    /// Restore the previous window position and size on startup.
    pub remember_window_position: bool,
    /// File extensions the user wants MDmeow registered to open on Windows.
    pub file_associations: Vec<String>,
    /// Accent colour. MDmeow defaults to Miku teal (#39C5BB).
    pub accent: String,
    /// Route remote assets through a user-specified HTTP/HTTPS/SOCKS5 proxy.
    pub proxy_enabled: bool,
    /// Proxy endpoint, e.g. http://127.0.0.1:7897 or socks5://127.0.0.1:7893.
    pub proxy_url: String,
    /// Check for new versions in the background.
    pub auto_check_updates: bool,
    /// User-configurable application shortcuts.
    pub shortcuts: ShortcutSettings,

    // --- app-managed state ---
    /// Suppress the startup prompt asking to register MDmeow in Windows Open With.
    pub open_with_prompt_dismissed: bool,
    /// Epoch seconds of the most recent automatic version check attempt.
    pub last_update_check: u64,
    /// Files to reopen on next launch (session restore).
    pub open_files: Vec<PathBuf>,
    /// Index into `open_files` of the tab that was active.
    pub active_tab: usize,
    pub window: WindowState,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            language: "system".to_string(),
            spellcheck: true,
            list_marker: "*".to_string(),
            show_path: false,
            open_last_session: true,
            always_show_tabbar: false,
            editor_font: String::new(),
            editor_font_size: 16,
            source_font: String::new(),
            source_font_size: 15,
            code_alternate_rows: true,
            code_line_wrap: true,
            code_alternate_row_color: "#FAFFFF".to_string(),
            remember_window_position: false,
            file_associations: vec![
                ".md".to_string(),
                ".markdown".to_string(),
                ".mdx".to_string(),
            ],
            accent: "#39C5BB".to_string(),
            proxy_enabled: false,
            proxy_url: String::new(),
            auto_check_updates: true,
            shortcuts: ShortcutSettings::default(),
            open_with_prompt_dismissed: false,
            last_update_check: 0,
            open_files: Vec::new(),
            active_tab: 0,
            window: WindowState::default(),
        }
    }
}

/// Where settings live and whether that location is the portable program folder.
#[derive(Debug, Clone)]
pub struct Store {
    pub path: PathBuf,
    pub portable: bool,
    /// True only when a Windows portable build wanted to keep settings beside
    /// the executable but that directory was not writable, so settings were
    /// moved to the normal per-user config directory.
    pub fallback: bool,
}

impl Store {
    /// Decide the settings location once at startup from the explicit runtime mode.
    pub fn locate() -> Self {
        if portable::current_mode() == portable::InstallMode::Portable {
            let dir = portable::portable_dir().unwrap_or_else(std::env::temp_dir);
            if directory_is_writable(&dir) {
                let _ = std::fs::create_dir_all(dir.join("data"));
                return Self {
                    path: dir.join("settings.toml"),
                    portable: true,
                    fallback: false,
                };
            }

            // A portable executable can still be launched from a protected
            // directory. Preserve settings by falling back to the normal user
            // config directory, and expose that exceptional case to the UI.
            return installed_store(true);
        }

        installed_store(false)
    }

    pub fn load(&self) -> Settings {
        std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|raw| toml::from_str(&raw).ok())
            .unwrap_or_default()
    }

    /// Write settings; returns the signature of the file just written.
    pub fn save(&self, settings: &Settings) -> anyhow::Result<Signature> {
        let body = toml::to_string_pretty(settings)?;
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&self.path, body)?;
        Ok(signature(&self.path).unwrap_or((0, 0)))
    }
}

fn installed_store(fallback: bool) -> Store {
    let base = portable::config_base().unwrap_or_else(std::env::temp_dir);
    let dir = base.join("MDmeow");
    let path = dir.join("settings.toml");
    if !path.exists() {
        let legacy = base.join("Mowl").join("settings.toml");
        if legacy.is_file() {
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::copy(&legacy, &path);
        }
    }
    let _ = std::fs::create_dir_all(&dir);
    Store {
        path,
        portable: false,
        fallback,
    }
}

fn directory_is_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }

    let probe = dir.join(format!(".mdmeow-write-probe-{}", std::process::id()));
    match std::fs::write(&probe, b"") {
        Ok(()) => {
            let _ = std::fs::remove_file(probe);
            true
        }
        Err(_) => false,
    }
}
fn signature(path: &Path) -> Option<Signature> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Some((meta.len(), mtime))
}

/// Poll `settings.toml` once a second; when it changes on disk from something
/// other than our own last write (i.e. a hand edit), reload and emit
/// `settings-changed` so the UI can update without a restart.
pub fn watch(path: PathBuf, last_write: LastWrite, app: AppHandle) {
    let mut seen = signature(&path);
    loop {
        std::thread::sleep(Duration::from_millis(1000));
        let now = signature(&path);
        if now == seen {
            continue;
        }
        seen = now;
        if now.is_some() && *last_write.lock().unwrap() == now {
            continue; // this was our own save
        }
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(settings) = toml::from_str::<Settings>(&raw) {
                let _ = app.emit(SETTINGS_CHANGED_EVENT, settings);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Settings;

    #[test]
    fn legacy_shortcut_settings_load_and_removed_fields_are_not_written() {
        let settings: Settings = toml::from_str(
            r#"
language = "zh-CN"
quit_on_escape = true
[shortcuts]
save = "Mod+Alt+S"
export = "Mod+E"
emoji = "Mod+."
"#,
        )
        .expect("old settings should stay readable");

        assert_eq!(settings.language, "zh-CN");
        assert_eq!(settings.shortcuts.save, "Mod+Alt+S");
        assert_eq!(settings.shortcuts.new_paragraph, "Mod+Enter");
        assert_eq!(settings.shortcuts.toggle_source, "Mod+/");
        let saved = toml::to_string_pretty(&settings).expect("settings should serialize");
        let saved: toml::Value = toml::from_str(&saved).unwrap();
        assert!(saved.get("quit_on_escape").is_none());
        let shortcuts = saved.get("shortcuts").unwrap();
        assert!(shortcuts.get("export").is_none());
        assert!(shortcuts.get("emoji").is_none());
        assert_eq!(
            shortcuts.get("new_paragraph").unwrap().as_str(),
            Some("Mod+Enter")
        );
    }

    #[test]
    fn plain_paragraph_default_works_without_shortcuts_and_can_be_overridden() {
        let missing: Settings = toml::from_str("spellcheck = false").unwrap();
        assert!(!missing.spellcheck);
        assert_eq!(missing.shortcuts.highlight, "Mod+Alt+H");
        assert_eq!(missing.shortcuts.new_paragraph, "Mod+Enter");
        let custom: Settings =
            toml::from_str("[shortcuts]\nnew_paragraph = \"Mod+Shift+Enter\"\n").unwrap();
        assert_eq!(custom.shortcuts.new_paragraph, "Mod+Shift+Enter");
        assert_eq!(custom.shortcuts.save, "Mod+S");
    }
}
