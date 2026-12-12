//! 识别结果数据 + 把主窗切到结果视图。
//!
//! 「提取文字」在覆盖窗里跑完 OCR 后，把框选图片（PNG data URL）、识别文本与逐行包围盒
//! （用于在图片上叠透明文字层、拖选文字）交给这里存起来，再通知主窗切到「识别结果」视图：
//! 图片在左、文字在右，都在同一个主窗里，不再单独开窗口。
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::LockExt;

/// 一行识别结果：`x/y/w/h` 是相对框选图片的物理像素包围盒。
#[derive(Clone, Serialize, Deserialize)]
pub struct OcrLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// 最近一次「提取文字」的结果：图片是 PNG 的 base64 data URL，文字按行拼接。
#[derive(Clone, Serialize)]
pub struct OcrPayload {
    pub image: String,
    pub text: String,
    pub lines: Vec<OcrLine>,
}

/// 结果数据来源。主窗切回控制栏后数据仍留着，下次识别会先覆盖。
#[derive(Default)]
pub struct OcrResultState(pub Mutex<Option<OcrPayload>>);

/// 保存结果，把主窗切到「识别结果」视图并通知前端重新取数据。
#[tauri::command]
pub async fn show_ocr_result(
    app: AppHandle,
    image: String,
    text: String,
    lines: Vec<OcrLine>,
) -> Result<(), String> {
    *app.state::<OcrResultState>().0.lock_recover() = Some(OcrPayload { image, text, lines });

    // 主窗可能还是 420×44 的控制栏（或设置视图），先换成结果尺寸；
    // 已经在结果视图时保持用户调整过的尺寸/位置不动。
    crate::commands::apply_main_view(&app, "result")?;

    if let Some(w) = app.get_webview_window("main") {
        // 主窗可能被最小化（控制栏/结果视图都有最小化按钮）：先还原再显示。
        let _ = w.unminimize();
        let _ = w.show();
        let _ = app.emit_to("main", "ocr-result", ());
        let _ = w.set_focus();
    }
    Ok(())
}

/// 读取最近一次识别结果（主窗加载/收到 `ocr-result` 后调用）。
#[tauri::command]
pub fn get_ocr_result(state: State<'_, OcrResultState>) -> Result<OcrPayload, String> {
    state
        .0
        .lock_recover()
        .clone()
        .ok_or_else(|| "暂无识别结果".to_string())
}
