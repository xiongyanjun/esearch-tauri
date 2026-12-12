//! 主窗视图尺寸管理。
//!
//! 主窗一个窗口承载三种视图：控制栏（420×44）/ 识别结果（1040×680）/ 设置（520×620）。
//! 视图切换时由 Rust 调整窗口尺寸与位置（避免前端窗口 API 的 ACL 授权）：
//!  · 从控制栏展开时记住控制栏的屏幕位置，收回时原位恢复；
//!  · 展开后居中显示在当前显示器上。
use std::sync::Mutex;

use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition};

use crate::LockExt;

pub const BAR_SIZE: (f64, f64) = (420.0, 44.0);
pub const RESULT_SIZE: (f64, f64) = (1040.0, 680.0);
pub const SETTINGS_SIZE: (f64, f64) = (520.0, 620.0);

/// 主窗当前视图与“控制栏位置”记忆。
pub struct MainViewState {
    /// "bar" | "result" | "settings"
    pub view: Mutex<String>,
    /// 控制栏在屏幕上的物理位置（展开成结果/设置前记下，收回时恢复）。
    pub bar_pos: Mutex<Option<PhysicalPosition<i32>>>,
}

impl Default for MainViewState {
    fn default() -> Self {
        Self {
            view: Mutex::new("bar".to_string()),
            bar_pos: Mutex::new(None),
        }
    }
}

/// 把主窗切到指定视图（尺寸 + 位置）。重复调用同一视图是幂等的。
pub fn apply_main_view(app: &AppHandle, view: &str) -> Result<(), String> {
    let Some(win) = app.get_webview_window("main") else {
        return Ok(());
    };
    let state = app.state::<MainViewState>();
    let prev = state.view.lock_recover().clone();
    if prev == view {
        return Ok(());
    }

    match view {
        "bar" => {
            let _ = win.set_resizable(false);
            win.set_size(LogicalSize::new(BAR_SIZE.0, BAR_SIZE.1))
                .map_err(|e| e.to_string())?;
            if let Some(pos) = *state.bar_pos.lock_recover() {
                let _ = win.set_position(pos);
            }
        }
        "result" => {
            if prev == "bar" {
                if let Ok(pos) = win.outer_position() {
                    *state.bar_pos.lock_recover() = Some(pos);
                }
            }
            let _ = win.set_resizable(true);
            win.set_size(LogicalSize::new(RESULT_SIZE.0, RESULT_SIZE.1))
                .map_err(|e| e.to_string())?;
            let _ = win.center();
        }
        "settings" => {
            if prev == "bar" {
                if let Ok(pos) = win.outer_position() {
                    *state.bar_pos.lock_recover() = Some(pos);
                }
            }
            let _ = win.set_resizable(false);
            win.set_size(LogicalSize::new(SETTINGS_SIZE.0, SETTINGS_SIZE.1))
                .map_err(|e| e.to_string())?;
            let _ = win.center();
        }
        _ => return Err(format!("未知视图: {view}")),
    }

    *state.view.lock_recover() = view.to_string();
    Ok(())
}

/// 前端切换视图时调用（`view` = bar / result / settings）。
#[tauri::command]
pub fn resize_main(app: AppHandle, view: String) -> Result<(), String> {
    apply_main_view(&app, &view)
}
