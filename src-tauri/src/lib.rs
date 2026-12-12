mod commands;
mod lock_ext;

pub use lock_ext::LockExt;

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WindowEvent,
};
use tauri_plugin_global_shortcut::ShortcutState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 全局快捷键（替代 Electron globalShortcut）：任一已注册热键按下即框选
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = commands::open_clip(&app).await;
                        });
                    }
                })
                .build(),
        )
        // 剪贴板（替代 Electron clipboard）
        .plugin(tauri_plugin_clipboard_manager::init())
        // 开机自启（默认开启，设置页可关闭）
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        // 框选覆盖窗的整屏截图缓存 + 当前全局热键
        .manage(commands::ClipState::default())
        .manage(commands::HotkeyState::default())
        .manage(commands::MainViewState::default())
        .manage(commands::OcrResultState::default())
        // 常驻系统托盘（任务栏通知区）
        .setup(|app| {
            // 统一图标来源：控制栏、主窗口（任务栏）和托盘都使用同一张应用图标。
            let app_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/128x128@2x.png"))
                .expect("failed to load app icon");
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_icon(app_icon.clone());
            }
            commands::init_autostart(app.handle());

            // 初始化全局热键：先同步填好 UI 展示值，再在后台线程注册
            //（注册会阻塞等待主线程，必须在 worker 上跑，避免死锁）。
            let initial = commands::read_saved_accel(app.handle());
            *app.state::<commands::HotkeyState>().accel.lock_recover() = initial;
            let hk_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let effective = commands::init_hotkey(&hk_handle);
                *hk_handle.state::<commands::HotkeyState>().accel.lock_recover() = effective;
            });

            let clip_item = MenuItem::with_id(app, "clip", "框选截图", true, None::<&str>)?;
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 eSearch", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &clip_item,
                    &show_item,
                    &PredefinedMenuItem::separator(app)?,
                    &quit_item,
                ],
            )?;

            let mut tray = TrayIconBuilder::with_id("main-tray")
                .tooltip("eSearch · Tauri（点击左键框选）")
                .menu(&menu)
                // 左键直接框选，右键才弹菜单
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "clip" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = commands::open_clip(&app).await;
                        });
                    }
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            // 用户可能把主窗最小化了：先还原再显示/聚焦，否则 show 不会取消最小化。
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = commands::open_clip(&app).await;
                        });
                    }
                });
            tray = tray.icon(app_icon);
            tray.build(app)?;

            // 预建一个隐藏的整屏覆盖窗并常驻：之后每次框选只换图 + show，省掉新建 WebView2 的延迟。
            // 必须在 worker 线程建窗（build 会 run_on_main_thread），稍等主事件循环起来再建。
            let pc_handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(400));
                if let Err(e) = commands::precreate_clip(&pc_handle) {
                    eprintln!("[setup] precreate_clip failed: {e}");
                }
            });
            Ok(())
        })
        // 关闭主窗时隐藏到托盘（常驻），真正退出走托盘菜单
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            // 框选编辑器
            commands::start_clip,
            commands::get_clip_image_rgba,
            commands::get_clip_windows,
            commands::uia_element_at,
            commands::show_clip_window,
            commands::close_clip_window,
            commands::copy_png_to_clipboard,
            commands::save_png_default,
            commands::clip_region_to_clipboard,
            // 全局快捷键（自定义 / 持久化）
            commands::get_hotkey,
            commands::set_hotkey,
            // 外观（跟随系统 / 浅色 / 深色，多视图同步）
            commands::get_theme,
            commands::set_theme,
            // 开机自启（默认开启，设置页可切换）
            commands::get_autostart,
            commands::set_autostart,
            // 界面语言（中 / 英，设置页可切换）
            commands::get_lang,
            commands::set_lang,
            // 主窗视图尺寸（控制栏 / 识别结果 / 设置）
            commands::resize_main,
            // 识别结果（提取文字后主窗切到结果视图：图片 + 文字）
            commands::show_ocr_result,
            commands::get_ocr_result,
            // 大模型（AI 提问 / 识图）：配置 / 对话
            commands::get_llm_config,
            commands::set_llm_config,
            commands::llm_chat,
            commands::llm_chat_messages,
            commands::llm_translate,
            commands::llm_chat_image,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}