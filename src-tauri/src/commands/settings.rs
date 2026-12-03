//! `settings.json` 的读写：主题、快捷键、开机自启共用一个文件。
//! 每次写入都先读再改，避免不同设置项互相覆盖。
use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

/// `settings.json` 的内容。字段都可缺省，读写时用“读-改-写”保留彼此。
#[derive(Serialize, Deserialize, Default)]
pub struct Settings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hotkey: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    /// 开机自启。缺省按开启处理（兼容没有该字段的旧配置）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autostart: Option<bool>,
    /// 界面语言（"zh" / "en"）。缺省中文。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("settings.json"))
}

pub fn read_settings(app: &AppHandle) -> Settings {
    settings_path(app)
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// 读取已保存的界面语言（`zh` / `en`），缺省中文。
pub fn read_saved_lang(app: &AppHandle) -> String {
    match read_settings(app).lang.as_deref() {
        Some(l @ ("zh" | "en")) => l.to_string(),
        _ => "zh".to_string(),
    }
}

/// 读取当前界面语言（供两个窗口启动时回填）。
#[tauri::command]
pub fn get_lang(app: AppHandle) -> String {
    read_saved_lang(&app)
}

/// 保存界面语言并广播 `lang-changed`：主窗与覆盖窗同时切换。
#[tauri::command]
pub fn set_lang(app: AppHandle, lang: String) -> Result<String, String> {
    if !matches!(lang.as_str(), "zh" | "en") {
        return Err(format!("无效的语言: {lang}"));
    }
    let mut s = read_settings(&app);
    s.lang = Some(lang.clone());
    write_settings(&app, &s)?;
    let _ = app.emit("lang-changed", &lang);
    Ok(lang)
}

pub fn write_settings(app: &AppHandle, s: &Settings) -> Result<(), String> {
    let path = settings_path(app).ok_or("无法定位配置目录")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| e.to_string())
}
