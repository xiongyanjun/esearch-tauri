//! 开机自启：配置持久化在 `settings.json`，注册/注销走 `tauri-plugin-autostart`。
//! 默认开启；老配置文件没有该字段时也按开启处理。
use tauri::AppHandle;
use tauri_plugin_autostart::ManagerExt;

use super::settings::{read_settings, write_settings};

pub const DEFAULT_AUTOSTART: bool = true;

pub fn read_saved_autostart(app: &AppHandle) -> bool {
    read_settings(app).autostart.unwrap_or(DEFAULT_AUTOSTART)
}

fn write_saved_autostart(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let mut s = read_settings(app);
    s.autostart = Some(enabled);
    write_settings(app, &s)
}

fn apply(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let manager = app.autolaunch();
    let result = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    result.map_err(|e| format!("设置开机自启失败：{e}"))
}

/// 启动时按保存值应用一次。
///
/// 开发模式跳过：否则写进系统启动项的是 `target/debug` 下的临时 exe，
/// 每次 `tauri dev` 路径都可能不同。release / 安装版会正常生效。
pub fn init_autostart(app: &AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    let enabled = read_saved_autostart(app);
    if let Err(e) = apply(app, enabled) {
        eprintln!("[autostart] 初始化失败: {e}");
    }
}

#[tauri::command]
pub fn get_autostart(app: AppHandle) -> bool {
    read_saved_autostart(&app)
}

#[tauri::command]
pub fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    apply(&app, enabled)?;
    write_saved_autostart(&app, enabled)?;
    Ok(enabled)
}
