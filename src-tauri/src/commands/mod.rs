//! 所有 `#[tauri::command]` 集中在此。
//! Tauri 的 WebView 没有 Node，原先 Electron 渲染进程里的原生调用
//! 都在这里用 Rust 实现，经 `invoke` 从前端调用。

mod autostart;
mod clip;
mod hotkey;
mod llm;
mod main_window;
mod result_window;
mod settings;

pub use autostart::*;
pub use clip::*;
pub use hotkey::*;
pub use llm::*;
pub use main_window::*;
pub use result_window::*;
pub use settings::*;
