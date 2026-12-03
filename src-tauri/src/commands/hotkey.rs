//! 全局快捷键：可自定义、持久化，触发「框选截图」。
//!
//! 注册走 `tauri-plugin-global-shortcut`。注意：该插件的 `register` 会
//! `run_on_main_thread` 并阻塞等待主线程 —— 所以**只能在 worker 线程调用**
//! （async 命令 / `async_runtime::spawn`），否则在主线程上会自等死锁
//! （与 `start_clip` 同类问题）。
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

/// 默认快捷键（跨平台写法；Windows 上即 Ctrl+Alt+A）。
pub const DEFAULT_HOTKEY: &str = "CommandOrControl+Alt+A";

/// 默认外观：跟随系统。
pub const DEFAULT_THEME: &str = "system";

/// 当前生效的快捷键（accelerator 字符串），供前端读取展示。
#[derive(Default)]
pub struct HotkeyState {
    pub accel: Mutex<String>,
}

/// `settings.json` 的内容。字段都可缺省，读写时用“读-改-写”保留彼此。
#[derive(Serialize, Deserialize, Default)]
struct Settings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hotkey: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    theme: Option<String>,
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("settings.json"))
}

fn read_settings(app: &AppHandle) -> Settings {
    settings_path(app)
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn write_settings(app: &AppHandle, s: &Settings) -> Result<(), String> {
    let path = settings_path(app).ok_or("无法定位配置目录")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| e.to_string())
}

fn read_saved(app: &AppHandle) -> Option<String> {
    read_settings(app)
        .hotkey
        .filter(|h| !h.trim().is_empty())
}

fn write_saved(app: &AppHandle, accel: &str) -> Result<(), String> {
    let mut s = read_settings(app);
    s.hotkey = Some(accel.to_string());
    write_settings(app, &s)
}

/// 读取已保存的外观主题（`system` / `light` / `dark`）。
pub fn read_saved_theme(app: &AppHandle) -> String {
    match read_settings(app).theme.as_deref() {
        Some(t @ ("light" | "dark" | "system")) => t.to_string(),
        _ => DEFAULT_THEME.to_string(),
    }
}

/// 读取当前主题（供两个窗口启动时回填）。
#[tauri::command]
pub fn get_theme(app: AppHandle) -> String {
    read_saved_theme(&app)
}

/// 保存主题并广播 `theme-changed`：主窗与覆盖窗同时切换。
#[tauri::command]
pub fn set_theme(app: AppHandle, theme: String) -> Result<String, String> {
    if !matches!(theme.as_str(), "light" | "dark" | "system") {
        return Err(format!("无效的主题: {theme}"));
    }
    let mut s = read_settings(&app);
    s.theme = Some(theme.clone());
    write_settings(&app, &s)?;
    let _ = app.emit("theme-changed", &theme);
    Ok(theme)
}

/// 校验并注册快捷键（会先清空旧的注册）。成功返回 `()`。
///
/// **必须在非主线程调用**（见文件头说明）。
pub fn register_hotkey(app: &AppHandle, accel: &str) -> Result<(), String> {
    // 先校验能否解析，避免把已生效的旧键清掉后新键又无效。
    let _: Shortcut = accel
        .parse()
        .map_err(|e| format!("无效的快捷键 \"{accel}\": {e}"))?;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    gs.register(accel)
        .map_err(|e| format!("注册快捷键失败: {e}"))?;
    Ok(())
}

/// 读取已保存的快捷键（不注册），供 setup 同步初始化 UI 展示。
pub fn read_saved_accel(app: &AppHandle) -> String {
    read_saved(app).unwrap_or_else(|| DEFAULT_HOTKEY.to_string())
}

/// 启动时调用（worker 线程）：读取已保存热键并注册，返回最终生效的 accelerator。
pub fn init_hotkey(app: &AppHandle) -> String {
    let saved = read_saved_accel(app);
    if register_hotkey(app, &saved).is_ok() {
        return saved;
    }
    eprintln!("[hotkey] 注册 \"{saved}\" 失败，回退默认 {DEFAULT_HOTKEY}");
    if saved != DEFAULT_HOTKEY && register_hotkey(app, DEFAULT_HOTKEY).is_ok() {
        return DEFAULT_HOTKEY.to_string();
    }
    eprintln!("[hotkey] 回退默认也失败，当前无全局快捷键");
    saved
}

/// 读取当前生效的快捷键（accelerator 字符串）。
#[tauri::command]
pub fn get_hotkey(state: State<'_, HotkeyState>) -> String {
    state.accel.lock().unwrap().clone()
}

/// 设置新的全局快捷键：注册成功则生效并持久化；失败则恢复旧键并返回错误。
///
/// 设为 `async`：注册会阻塞等待主线程，必须跑在 worker 线程上。
#[tauri::command]
pub async fn set_hotkey(
    app: AppHandle,
    state: State<'_, HotkeyState>,
    accel: String,
) -> Result<String, String> {
    let old = state.accel.lock().unwrap().clone();
    if let Err(e) = register_hotkey(&app, &accel) {
        // 注册失败：尽量恢复旧键，保证仍可用
        if !old.is_empty() {
            let _ = register_hotkey(&app, &old);
        }
        return Err(e);
    }
    if let Err(e) = write_saved(&app, &accel) {
        eprintln!("[hotkey] 写入配置失败: {e}");
    }
    *state.accel.lock().unwrap() = accel.clone();
    // 主窗控制栏的截图按钮 tooltip 据此更新
    let _ = app.emit("hotkey-changed", &accel);
    Ok(accel)
}
