//! 框选编辑器（clip）相关命令。
//! 流程：先抓屏 -> 缓存 -> 打开一个覆盖整个虚拟桌面的无边框窗口 -> 前端 canvas 画框选 ->
//! 确认后裁剪 PNG -> 写剪贴板 / OCR。
//!
//! 跨屏：只用一个覆盖窗（label `clip`），窗口几何 = 所有显示器并集的**物理像素**；
//! 截图也按虚拟桌面拼成一张。这样鼠标拖动可以自然跨过显示器边界，选区也能跨屏。
//! 覆盖窗内的坐标统一以“虚拟桌面左上角”为原点（物理像素），前端再按 DPI 换算成 CSS 像素。
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use xcap::Monitor;

use crate::LockExt;

#[derive(Clone)]
pub struct ClipShot {
    /// 抓屏的原始 RGBA 字节（width*height*4）。不做 PNG 编码/落盘/base64 ——
    /// PNG 编码约 200ms，是启动截屏延迟的大头，故直接走二进制原始像素。
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// 虚拟桌面左上角（绝对物理像素）。rgba 里 (0,0) 对应该点。
    pub x: i32,
    pub y: i32,
}

/// 覆盖窗“自动框选窗口”用的窗口矩形（**绝对物理像素**，虚拟桌面坐标）。
/// 按 z 序从高到低排列，命中测试取第一个包含光标的窗口。
#[derive(Clone, serde::Serialize)]
pub struct WinRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub title: String,
    /// 顶层窗口句柄：前端拿它做 UIA 元素级命中（子窗口为 0）。
    pub hwnd: u64,
    /// 应用内部的子窗口（面板/内容区/控件），坐标同样是绝对物理像素。
    /// 已按“深度从深到浅、同深度按 z 序”排好：前端取第一个包含光标的即可。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<WinRect>,
}

/// 缓存“打开覆盖窗之前”的虚拟桌面截图，供 clip 页面取用。
#[derive(Default)]
pub struct ClipState {
    /// 虚拟桌面合成截图（跨所有显示器）。
    pub shot: Mutex<Option<ClipShot>>,
    /// 抓屏时采集到的可见窗口（绝对物理像素，z 序从上到下）。
    pub windows: Mutex<Vec<WinRect>>,
    /// 覆盖窗当前对应的虚拟桌面几何（物理像素 x,y,w,h）。
    /// 显示器重排后据此重新定位，避免窗口留在旧位置。
    pub geo: Mutex<Option<(i32, i32, u32, u32)>>,
    /// 是否正在打开覆盖窗（防止连点托盘并发进入造成标签冲突/死锁）。
    pub opening: AtomicBool,
    /// 打开覆盖窗前主窗是否可见：可见才在结束时恢复；托盘隐藏态则保持隐藏，
    /// 避免每次截图时主窗“弹出来一下”。
    pub main_was_visible: AtomicBool,
    /// 打开序号：每次 open/close 都会自增。用于让“兜底延迟显示”线程判断自己是否已过期
    /// （用户已关闭/重新打开），避免关闭后被旧的兜底任务把覆盖窗又弹回来。
    pub open_token: AtomicU64,
}

/// 退出作用域时自动把 `opening` 复位为 false。
struct OpeningGuard<'a>(&'a AtomicBool);
impl Drop for OpeningGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// 枚举所有显示器，按位置排序（保证每次打开顺序一致）。
fn list_monitors() -> Result<Vec<Monitor>, String> {
    let mut monitors = Monitor::all().map_err(|e| e.to_string())?;
    monitors.sort_by_key(|m| (m.y().unwrap_or(0), m.x().unwrap_or(0)));
    Ok(monitors)
}

/// 所有显示器的并集：虚拟桌面几何（绝对物理像素）。
fn virtual_bounds(mons: &[Monitor]) -> Option<(i32, i32, u32, u32)> {
    let mut minx = i32::MAX;
    let mut miny = i32::MAX;
    let mut maxx = i32::MIN;
    let mut maxy = i32::MIN;
    let mut any = false;
    for m in mons {
        let (Ok(x), Ok(y), Ok(w), Ok(h)) = (m.x(), m.y(), m.width(), m.height()) else {
            continue;
        };
        if w == 0 || h == 0 {
            continue;
        }
        any = true;
        minx = minx.min(x);
        miny = miny.min(y);
        maxx = maxx.max(x + w as i32);
        maxy = maxy.max(y + h as i32);
    }
    if !any {
        return None;
    }
    Some((minx, miny, (maxx - minx) as u32, (maxy - miny) as u32))
}

/// 抓取所有显示器，拼成一张虚拟桌面大小的 RGBA 图（跨屏选区直接在这张图上裁）。
fn capture_virtual_desktop(
    mons: &[Monitor],
    vx: i32,
    vy: i32,
    vw: u32,
    vh: u32,
) -> Option<ClipShot> {
    let mut buf = vec![0u8; vw as usize * vh as usize * 4];
    let dst_stride = vw as usize * 4;
    let mut any = false;
    for m in mons {
        let (mx, my) = (m.x().unwrap_or(0), m.y().unwrap_or(0));
        let img = match m.capture_image() {
            Ok(img) => img,
            Err(e) => {
                eprintln!("[start_clip] capture at ({mx},{my}) failed: {e}");
                continue;
            }
        };
        let (w, h) = (img.width(), img.height());
        let raw = img.into_raw();
        let ox = (mx - vx) as usize;
        let oy = (my - vy) as usize;
        if ox >= vw as usize || oy >= vh as usize {
            continue;
        }
        let copy_w = (w as usize).min(vw as usize - ox);
        let row_bytes = w as usize * 4;
        let copy_bytes = copy_w * 4;
        for row in 0..h as usize {
            let dy = oy + row;
            if dy >= vh as usize {
                break;
            }
            let src_off = row * row_bytes;
            let dst_off = dy * dst_stride + ox * 4;
            buf[dst_off..dst_off + copy_bytes]
                .copy_from_slice(&raw[src_off..src_off + copy_bytes]);
        }
        any = true;
    }
    if !any {
        return None;
    }
    Some(ClipShot {
        rgba: buf,
        width: vw,
        height: vh,
        x: vx,
        y: vy,
    })
}

/// 覆盖窗最终会落在哪块屏（虚拟桌面中心点所在屏），用它的 DPI 建窗。
fn virtual_scale(mons: &[Monitor], geo: (i32, i32, u32, u32)) -> f32 {
    let cx = geo.0 + geo.2 as i32 / 2;
    let cy = geo.1 + geo.3 as i32 / 2;
    for m in mons {
        if let (Ok(x), Ok(y), Ok(w), Ok(h)) = (m.x(), m.y(), m.width(), m.height()) {
            if cx >= x && cx < x + w as i32 && cy >= y && cy < y + h as i32 {
                return m.scale_factor().unwrap_or(1.0);
            }
        }
    }
    1.0
}

/// 采集当前屏幕上可见的顶层窗口矩形（虚拟桌面绝对坐标，物理像素，按 z 序从上到下）。
///
/// 供覆盖窗实现“鼠标悬停到哪个窗口就自动框选哪个窗口”。必须在**主窗/覆盖窗都隐藏之后**调用，
/// 否则会把我们自己的窗口也列进去。过滤：不可见、最小化、DWM 被 cloak（UWP 虚拟桌面）、
/// 工具窗口（`WS_EX_TOOLWINDOW`，含任务栏/托盘弹出层）、桌面与任务栏的系统类、本进程窗口。
///
/// 每个顶层窗口还会枚举其**子窗口**（应用内部的面板/内容区/控件），用于选择应用内部的区域。
#[cfg(windows)]
fn collect_windows() -> Vec<WinRect> {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct RECT {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(cb: extern "system" fn(*mut c_void, isize) -> i32, lparam: isize) -> i32;
        fn EnumChildWindows(
            parent: *mut c_void,
            cb: extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn GetWindowRect(hwnd: *mut c_void, rect: *mut RECT) -> i32;
        fn GetWindowLongW(hwnd: *mut c_void, index: i32) -> i32;
        fn GetWindowTextW(hwnd: *mut c_void, buf: *mut u16, max: i32) -> i32;
        fn GetClassNameW(hwnd: *mut c_void, buf: *mut u16, max: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, pid: *mut u32) -> u32;
        fn GetParent(hwnd: *mut c_void) -> *mut c_void;
    }
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmGetWindowAttribute(
            hwnd: *mut c_void,
            attr: u32,
            pv: *mut c_void,
            cb: u32,
        ) -> i32;
    }

    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
    const DWMWA_CLOAKED: u32 = 14;

    fn class_name(hwnd: *mut c_void) -> String {
        let mut buf = [0u16; 128];
        let n = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) }.max(0) as usize;
        String::from_utf16_lossy(&buf[..n])
    }

    fn window_text(hwnd: *mut c_void) -> String {
        let mut buf = [0u16; 512];
        let n = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) }.max(0) as usize;
        String::from_utf16_lossy(&buf[..n])
    }

    /// 子窗口的展示名：优先用窗口文字；没有文字时按常见类名给个友好名字。
    fn friendly_child_title(class: &str, text: String) -> String {
        match class {
            "Chrome_RenderWidgetHostHWND"
            | "SHELLDLL_DefView"
            | "Windows.UI.Composition.DesktopWindowContentBridge"
            | "ApplicationFrameInputSinkWindow" => "内容区".into(),
            "TITLE_BAR_SCAFFOLDING_WINDOW_CLASS" | "ApplicationFrameTitleBarWindow" => {
                "标题栏".into()
            }
            "DRAG_BAR_WINDOW_CLASS" => "标签栏".into(),
            _ => text,
        }
    }

    /// 子窗口枚举上下文。
    struct ChildCtx {
        top: *mut c_void,
        /// 父窗口（顶层）的可见边框，子窗口先裁到这里。
        parent: RECT,
        /// (深度, 矩形)。深度越大越“内部”，用于前端优先选中。
        out: Vec<(i32, WinRect)>,
    }

    extern "system" fn child_proc(hwnd: *mut c_void, lparam: isize) -> i32 {
        unsafe {
            let ctx = &mut *(lparam as *mut ChildCtx);
            if IsWindowVisible(hwnd) == 0 {
                return 1;
            }
            let class = class_name(hwnd);
            // Chromium/Electron 的合成器辅助窗口：和渲染窗口重叠，纯噪音
            if matches!(class.as_str(), "Intermediate D3D Window" | "Chrome_WidgetWin_0") {
                return 1;
            }
            let mut r = RECT::default();
            if GetWindowRect(hwnd, &mut r) == 0 {
                return 1;
            }
            // 裁剪到父窗口可见边框内
            let x0 = r.left.max(ctx.parent.left);
            let y0 = r.top.max(ctx.parent.top);
            let x1 = r.right.min(ctx.parent.right);
            let y1 = r.bottom.min(ctx.parent.bottom);
            if x1 - x0 < 60 || y1 - y0 < 30 {
                return 1;
            }
            // 深度：沿 GetParent 走到顶层窗口
            let mut depth = 0i32;
            let mut p = hwnd;
            loop {
                let pp = GetParent(p);
                if pp.is_null() {
                    break;
                }
                depth += 1;
                if pp == ctx.top || depth > 64 {
                    break;
                }
                p = pp;
            }
            let title = friendly_child_title(&class, window_text(hwnd));
            ctx.out.push((
                depth,
                WinRect {
                    x: x0,
                    y: y0,
                    w: x1 - x0,
                    h: y1 - y0,
                    title,
                    hwnd: 0,
                    children: Vec::new(),
                },
            ));
            1
        }
    }

    struct Ctx {
        out: Vec<WinRect>,
        pid: u32,
    }

    extern "system" fn enum_proc(hwnd: *mut c_void, lparam: isize) -> i32 {
        unsafe {
            let ctx = &mut *(lparam as *mut Ctx);
            if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
                return 1;
            }
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            if ex & WS_EX_TOOLWINDOW != 0 {
                return 1;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == ctx.pid {
                return 1;
            }
            let mut cloaked = 0u32;
            if DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                std::mem::size_of::<u32>() as u32,
            ) == 0
                && cloaked != 0
            {
                return 1;
            }

            let class = class_name(hwnd);
            if matches!(
                class.as_str(),
                "Progman"
                    | "WorkerW"
                    | "Shell_TrayWnd"
                    | "Shell_SecondaryTrayWnd"
                    | "Windows.UI.Core.CoreWindow"
            ) {
                return 1;
            }

            let title = window_text(hwnd);

            // 优先用 DWM 的“扩展边框”（去掉不可见的缩放边框），失败再退回 GetWindowRect。
            let mut r = RECT::default();
            let ok = DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut r as *mut RECT as *mut c_void,
                std::mem::size_of::<RECT>() as u32,
            ) == 0
                || GetWindowRect(hwnd, &mut r) != 0;
            if !ok {
                return 1;
            }
            let (w, h) = (r.right - r.left, r.bottom - r.top);
            if w < 24 || h < 24 {
                return 1;
            }

            // 枚举应用内部的子窗口
            let mut cctx = ChildCtx {
                top: hwnd,
                parent: r,
                out: Vec::new(),
            };
            EnumChildWindows(hwnd, child_proc, &mut cctx as *mut ChildCtx as isize);
            // 深度从深到浅（稳定排序：同深度保持枚举时的 z 序）
            cctx.out.sort_by(|a, b| b.0.cmp(&a.0));
            // 同一块区域的层层包装（如 SHELLDLL_DefView → DirectUIHWND）只保留最内层，
            // 但若内层没有标题，就借用外层更有意义的标题（“内容区”“导航窗格”等）。
            let mut children: Vec<WinRect> = Vec::new();
            for (_, r) in cctx.out {
                if let Some(existing) = children.iter_mut().find(|m| {
                    (m.x - r.x).abs() <= 2
                        && (m.y - r.y).abs() <= 2
                        && (m.w - r.w).abs() <= 2
                        && (m.h - r.h).abs() <= 2
                }) {
                    if existing.title.is_empty() && !r.title.is_empty() {
                        existing.title = r.title;
                    }
                    continue;
                }
                children.push(r);
            }

            ctx.out.push(WinRect {
                x: r.left,
                y: r.top,
                w,
                h,
                title,
                hwnd: hwnd as u64,
                children,
            });
            1
        }
    }

    let mut ctx = Ctx {
        out: Vec::new(),
        pid: std::process::id(),
    };
    unsafe {
        EnumWindows(enum_proc, &mut ctx as *mut Ctx as isize);
    }
    ctx.out
}

#[cfg(not(windows))]
fn collect_windows() -> Vec<WinRect> {
    Vec::new()
}

fn restore_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// 关闭主窗的 DWM 过渡/淡出动画（Windows）。
/// 否则 `hide()` 后的淡出动画（~200ms）会被 130ms 后的抓屏截成半透明“残影”。
/// 通过 `DWMWA_TRANSITIONS_FORCEDISABLED` 让该窗口的显示/隐藏瞬时完成，既消除残影又不增加延迟。
#[cfg(windows)]
fn disable_window_transitions(window: &tauri::WebviewWindow) -> bool {
    use std::ffi::c_void;
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            dwattribute: u32,
            pvattribute: *const c_void,
            cbattribute: u32,
        ) -> i32;
    }
    const DWMWA_TRANSITIONS_FORCEDISABLED: u32 = 3;
    if let Ok(hwnd) = window.hwnd() {
        let disable: u32 = 1;
        let hr = unsafe {
            DwmSetWindowAttribute(
                hwnd.0 as *mut c_void,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                &disable as *const u32 as *const c_void,
                std::mem::size_of::<u32>() as u32,
            )
        };
        eprintln!("[dwm] disable transitions hr={hr}");
        return hr == 0;
    }
    false
}

#[cfg(not(windows))]
fn disable_window_transitions(_window: &tauri::WebviewWindow) -> bool {
    false
}

/// 把覆盖窗提到顶层窗口带的最上面（盖住任务栏/其它置顶窗口）。
#[cfg(windows)]
fn raise_topmost(window: &WebviewWindow) {
    use std::ffi::c_void;
    #[link(name = "user32")]
    extern "system" {
        fn SetWindowPos(
            hwnd: *mut c_void,
            after: *mut c_void,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }
    const HWND_TOPMOST: isize = -1;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOACTIVATE: u32 = 0x0010;
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            SetWindowPos(
                hwnd.0 as *mut c_void,
                HWND_TOPMOST as *mut c_void,
                0,
                0,
                0,
                0,
                SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE,
            );
        }
    }
}

#[cfg(not(windows))]
fn raise_topmost(_window: &WebviewWindow) {}

/// 按物理像素把覆盖窗钉到虚拟桌面上。
///
/// 跨屏窗口横跨不同 DPI 的显示器时，Windows 会在移动窗口后**异步**发 WM_DPICHANGED，
/// 并按“逻辑尺寸不变”重新缩放窗口。若在 DPI 切换前就 set_size，窗口会变成 1.25 倍大，
/// 截图右下角被裁掉。这里先定位，等 `scale_factor` 稳定到预期值，再钉尺寸。
fn pin_geometry(win: &WebviewWindow, geo: (i32, i32, u32, u32), expected: f32) {
    let _ = win.set_position(PhysicalPosition::new(geo.0, geo.1));
    for _ in 0..40 {
        let s = win.scale_factor().unwrap_or(expected as f64) as f32;
        if (s - expected).abs() < 0.01 {
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    let _ = win.set_size(PhysicalSize::new(geo.2, geo.3));
}

/// 创建覆盖整个虚拟桌面的隐藏覆盖窗。
///
/// builder 的 `inner_size`/`position` 只接受**逻辑**尺寸（会按窗口所在屏的 DPI 换算），
/// 跨屏且各屏 DPI 不同时容易差几个像素；所以建窗后再用物理像素精确定位一次。
fn build_clip_window(
    app: &AppHandle,
    geo: (i32, i32, u32, u32),
    scale: f32,
) -> Result<WebviewWindow, String> {
    let (x, y, w, h) = geo;
    let s = if scale > 0.0 { scale as f64 } else { 1.0 };
    let win = WebviewWindowBuilder::new(app, "clip", WebviewUrl::App("clip.html".into()))
        .title("clip")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .inner_size(w as f64 / s, h as f64 / s)
        .position(x as f64 / s, y as f64 / s)
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    let _ = win.set_position(PhysicalPosition::new(x, y));
    let _ = win.set_size(PhysicalSize::new(w, h));
    Ok(win)
}

/// 打开框选覆盖窗的核心逻辑（命令入口与托盘菜单共用）。
///
/// 必须在 **async 上下文（worker 线程）** 调用：`WebviewWindowBuilder::build()`
/// 会 `run_on_main_thread` 再阻塞等待，若在主线程（同步命令）里跑会自等死锁
/// （表现为只抓到屏、覆盖窗永不出现）。
pub async fn open_clip(app: &AppHandle) -> Result<(), String> {
    eprintln!("[start_clip] begin");
    let state = app.state::<ClipState>();
    // 并发去重：连点托盘/快捷键时，若已有一次正在打开就直接忽略后续，避免
    // 多个任务同时建同一标签窗口（报错）或在主线程上互相等待（卡住）。
    if state.opening.swap(true, Ordering::SeqCst) {
        eprintln!("[start_clip] already opening, ignore duplicate");
        return Ok(());
    }
    let _guard = OpeningGuard(&state.opening);

    // 记录主窗此刻是否可见：结束时据此决定要不要把它显示回来（托盘隐藏态就别弹出来）。
    let was_visible = app
        .get_webview_window("main")
        .map(|w| w.is_visible().unwrap_or(false))
        .unwrap_or(false);
    state.main_was_visible.store(was_visible, Ordering::SeqCst);
    // 本次打开序号：兜底线程据此判断自己是否已被后续 close/open 作废。
    let my_token = state.open_token.fetch_add(1, Ordering::SeqCst) + 1;

    // 关闭主窗的 DWM 淡出动画，避免 hide 后抓到半透明“关闭残影”：
    // 成功则隐藏瞬时完成（130ms 足够）；失败且主窗可见时退避 320ms 以覆盖淡出。
    let transitions_off = app
        .get_webview_window("main")
        .map(|w| disable_window_transitions(&w))
        .unwrap_or(false);
    let hide_wait = if was_visible && !transitions_off {
        Duration::from_millis(320)
    } else {
        Duration::from_millis(130)
    };

    // 隐藏主窗，避免把自己截进去（设置/识别结果都已在主窗内，随之一起隐藏）
    if let Some(main) = app.get_webview_window("main") {
        let ok = main.hide().is_ok();
        eprintln!("[start_clip] hide main ok={ok}");
    }
    // 等主窗真正从桌面消失再抓（Windows 隐藏有淡出动画，太快会把主窗截进去）。
    std::thread::sleep(hide_wait);
    if let Some(main) = app.get_webview_window("main") {
        eprintln!(
            "[start_clip] main.is_visible after hide = {:?}",
            main.is_visible().unwrap_or(true)
        );
    }

    let mons = match list_monitors() {
        Ok(m) if !m.is_empty() => m,
        Ok(_) => {
            if was_visible {
                restore_main(app);
            }
            return Err("没有可用屏幕".into());
        }
        Err(e) => {
            if was_visible {
                restore_main(app);
            }
            return Err(e);
        }
    };
    let Some(geo) = virtual_bounds(&mons) else {
        if was_visible {
            restore_main(app);
        }
        return Err("没有可用屏幕".into());
    };

    // 抓所有屏幕并拼成虚拟桌面；窗口枚举只做一次（绝对坐标）
    let Some(shot) = capture_virtual_desktop(&mons, geo.0, geo.1, geo.2, geo.3) else {
        if was_visible {
            restore_main(app);
        }
        return Err("抓屏失败".into());
    };
    let all_windows = collect_windows();
    eprintln!(
        "[start_clip] virtual desktop {geo:?}, {} window(s)",
        all_windows.len()
    );
    *state.shot.lock_recover() = Some(shot);
    *state.windows.lock_recover() = all_windows;

    // 覆盖窗：已存在就复用，显示器重排后重新定位
    let win = match app.get_webview_window("clip") {
        Some(w) => w,
        None => match build_clip_window(app, geo, virtual_scale(&mons, geo)) {
            Ok(w) => {
                let off = disable_window_transitions(&w);
                eprintln!("[start_clip] built clip {geo:?} transitions_off={off}");
                w
            }
            Err(e) => {
                if was_visible {
                    restore_main(app);
                }
                return Err(format!("创建覆盖窗失败: {e}"));
            }
        },
    };
    // 每次打开都钉一次物理几何：启动预建时窗口可能刚经历 DPI 切换、被放大过
    pin_geometry(&win, geo, virtual_scale(&mons, geo));
    *state.geo.lock_recover() = Some(geo);

    // 旧版“每屏一个覆盖窗”（clip-0、clip-1…）若还在，直接藏掉
    for (label, w) in app.webview_windows() {
        if label.starts_with("clip-") {
            let _ = w.hide();
        }
    }

    // 通知覆盖窗页面：重置并载入新截图后显示
    if let Err(e) = app.emit_to("clip", "clip-show", ()) {
        eprintln!("[start_clip] emit clip-show failed: {e}");
    }

    // 兜底：页面若没响应 clip-show（极少，如启动瞬间页面还没加载好），
    // 1.5s 后 reload（重载会重新 init → 取到刚缓存的截图并自行显示）；
    // 再过 1.5s 仍不显示则强制 show，避免主窗已隐藏却什么都不出现。
    // 必须先确认本次打开仍“有效”（期间没被 close/再次 open），否则会误弹。
    {
        let app2 = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1500));
            if app2.state::<ClipState>().open_token.load(Ordering::SeqCst) != my_token {
                return;
            }
            if let Some(w) = app2.get_webview_window("clip") {
                if !w.is_visible().unwrap_or(false) {
                    eprintln!("[start_clip] safety: reload clip");
                    let _ = w.eval("location.reload();");
                }
            }
            std::thread::sleep(Duration::from_millis(1500));
            if app2.state::<ClipState>().open_token.load(Ordering::SeqCst) != my_token {
                return;
            }
            if let Some(w) = app2.get_webview_window("clip") {
                if !w.is_visible().unwrap_or(false) {
                    eprintln!("[start_clip] safety: force show clip");
                    let _ = w.show();
                    raise_topmost(&w);
                }
            }
        });
    }

    Ok(())
}

/// 应用启动时预建跨屏覆盖窗并常驻，之后每次框选只“换图+显示”，
/// 省掉每次新建 WebView2 的 ~0.4–0.5s。必须在 worker 线程调用（build 会 run_on_main_thread）。
pub fn precreate_clip(app: &AppHandle) -> Result<(), String> {
    let mons = list_monitors()?;
    let Some(geo) = virtual_bounds(&mons) else {
        return Ok(());
    };
    let state = app.state::<ClipState>();
    let win = match app.get_webview_window("clip") {
        Some(w) => w,
        None => {
            let w = build_clip_window(app, geo, virtual_scale(&mons, geo))?;
            // 关闭该窗口的 DWM 过渡：显示时不再播放动画（否则会闪一帧桌面壁纸）。
            let off = disable_window_transitions(&w);
            eprintln!("[precreate_clip] clip {geo:?} transitions_off={off}");
            w
        }
    };
    // 建窗时窗口可能落在 DPI 不同的屏上而被异步放大：等 DPI 稳定后按物理像素钉一次
    pin_geometry(&win, geo, virtual_scale(&mons, geo));
    *state.geo.lock_recover() = Some(geo);
    Ok(())
}

/// 前端命令入口（async 以跑在 worker 线程，见 [`open_clip`]）。
#[tauri::command]
pub async fn start_clip(app: AppHandle) -> Result<(), String> {
    open_clip(&app).await
}

/// 一块显示器的物理像素矩形（覆盖窗用它把工具条/操作栏/提示限制在同一块屏内）。
#[derive(Clone, serde::Serialize)]
pub struct DisplayRect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

/// 覆盖窗“自动框选窗口”所需的信息。
#[derive(Clone, serde::Serialize)]
pub struct ClipHoverInfo {
    /// 可见窗口矩形（**绝对物理像素**，z 序从上到下）。
    pub windows: Vec<WinRect>,
    /// 当前光标位置（绝对物理像素）；取不到则为 None。
    pub cursor: Option<[i32; 2]>,
    /// 虚拟桌面左上角（绝对物理像素）。前端用它把绝对坐标换成覆盖窗内坐标。
    pub origin: [i32; 2],
    /// 各显示器矩形（**绝对物理像素**），用于把浮动面板限制在同一块屏内。
    pub displays: Vec<DisplayRect>,
}

#[cfg(windows)]
fn cursor_pos() -> Option<(i32, i32)> {
    #[repr(C)]
    struct POINT {
        x: i32,
        y: i32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetCursorPos(p: *mut POINT) -> i32;
    }
    let mut p = POINT { x: 0, y: 0 };
    if unsafe { GetCursorPos(&mut p) } != 0 {
        Some((p.x, p.y))
    } else {
        None
    }
}

#[cfg(not(windows))]
fn cursor_pos() -> Option<(i32, i32)> {
    None
}

/// 取回抓屏时采集的可见窗口矩形 + 当前光标位置，供覆盖窗做自动框选。
#[tauri::command]
pub fn get_clip_windows(state: State<'_, ClipState>) -> ClipHoverInfo {
    let windows = state.windows.lock().map(|w| w.clone()).unwrap_or_default();
    let origin = state
        .shot
        .lock()
        .ok()
        .and_then(|s| s.as_ref().map(|s| [s.x, s.y]))
        .unwrap_or([0, 0]);
    let displays = Monitor::all()
        .map(|ms| {
            ms.iter()
                .map(|m| DisplayRect {
                    x: m.x().unwrap_or(0),
                    y: m.y().unwrap_or(0),
                    w: m.width().unwrap_or(0),
                    h: m.height().unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default();
    ClipHoverInfo {
        windows,
        cursor: cursor_pos().map(|(x, y)| [x, y]),
        origin,
        displays,
    }
}

/// clip 页面取回虚拟桌面截图：返回 `ArrayBuffer`，内容为 `[w LE u32][h LE u32][RGBA...]`。
/// 传原始像素（无 PNG 编码/解码），前端用 ImageBitmap 直接绘制，省掉约 200ms 编码。
#[tauri::command]
pub fn get_clip_image_rgba(state: State<'_, ClipState>) -> Result<tauri::ipc::Response, String> {
    // 直接借锁里的数据拼返回包，避免再复制一份 30MB 级的 RGBA
    let guard = state.shot.lock_recover();
    let shot = guard.as_ref().ok_or_else(|| "无截图缓存".to_string())?;
    let mut out = Vec::with_capacity(8 + shot.rgba.len());
    out.extend_from_slice(&shot.width.to_le_bytes());
    out.extend_from_slice(&shot.height.to_le_bytes());
    out.extend_from_slice(&shot.rgba);
    eprintln!(
        "[get_clip_image_rgba] {}x{} bytes={}",
        shot.width,
        shot.height,
        out.len()
    );
    Ok(tauri::ipc::Response::new(out))
}

/// 首帧绘制完成后显示覆盖窗（避免白屏闪烁）。
///
/// 覆盖窗是“虚拟桌面大小的普通置顶窗”，不是全屏窗：`show()` 之后再
/// `SetWindowPos(HWND_TOPMOST)` 把它提到置顶带最上面，才能盖住任务栏。
#[tauri::command]
pub fn show_clip_window(window: WebviewWindow) {
    eprintln!("[show_clip_window] {}", window.label());
    let _ = window.show();
    raise_topmost(&window);
    let _ = window.set_focus();
}

/// 关闭覆盖窗并恢复主窗。注意：这里用 hide 而非 close —— 覆盖窗保留下来
/// 供下次框选复用（避免每次重新创建 WebView2 的延迟）。
/// 只有打开覆盖窗前主窗本来是可见的，才把它显示回来；托盘隐藏态则保持隐藏（不弹窗）。
#[tauri::command]
pub fn close_clip_window(app: AppHandle, window: WebviewWindow) {
    // 作废本轮的兜底延迟显示任务，避免关闭后又被“兜底”弹回来。
    app.state::<ClipState>()
        .open_token
        .fetch_add(1, Ordering::SeqCst);
    // 调用方页面在 invoke 之前已经铺好纯色遮罩（closeOverlay），可以立即隐藏。
    let _ = window.hide();
    // 截图前主窗可见才恢复显示；托盘隐藏态保持隐藏，不“弹出来一下”。
    // 提取文字时 show_ocr_result 已把主窗切到结果视图并显示，这里两种情况都会显示它。
    if app
        .state::<ClipState>()
        .main_was_visible
        .load(Ordering::SeqCst)
    {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.show();
        }
    }
    // 覆盖窗隐藏后把焦点交还主窗（仅在主窗可见时；托盘隐藏态不抢焦点）。
    if let Some(main) = app.get_webview_window("main") {
        if main.is_visible().unwrap_or(false) {
            let _ = main.set_focus();
        }
    }
}

/// 把 PNG 字节写入系统剪贴板（图片）。
#[tauri::command]
pub fn copy_png_to_clipboard(bytes: Vec<u8>) -> Result<(), String> {
    let img = image::load_from_memory(&bytes)
        .map_err(|e| e.to_string())?
        .to_rgba8();
    let (w, h) = img.dimensions();
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    cb.set_image(arboard::ImageData {
        width: w as usize,
        height: h as usize,
        bytes: std::borrow::Cow::Owned(img.into_raw()),
    })
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 保存 PNG 到用户图片目录（Pictures/esearch-clip-<ts>.png），返回路径。
#[tauri::command]
pub fn save_png_default(bytes: Vec<u8>) -> Result<String, String> {
    let base = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map_err(|_| "找不到用户目录".to_string())?;
    let dir = std::path::Path::new(&base).join("Pictures");
    let _ = std::fs::create_dir_all(&dir);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("esearch-clip-{ts}.png"));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

fn load_shot_rgba(shot: &ClipShot) -> Result<image::RgbaImage, String> {
    image::RgbaImage::from_raw(shot.width, shot.height, shot.rgba.clone())
        .ok_or_else(|| "截图原始像素尺寸不匹配".to_string())
}

fn crop_region(shot: &ClipShot, x: u32, y: u32, w: u32, h: u32) -> Result<image::RgbaImage, String> {
    let img = load_shot_rgba(shot)?;
    let (iw, ih) = img.dimensions();
    if x >= iw || y >= ih {
        return Err("选区超出图像范围".into());
    }
    let cw = w.min(iw - x).max(1);
    let ch = h.min(ih - y).max(1);
    Ok(image::imageops::crop_imm(&img, x, y, cw, ch).to_image())
}

fn shot_for(state: &State<'_, ClipState>) -> Result<ClipShot, String> {
    state
        .shot
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "无截图缓存".to_string())
}

/// 按物理像素矩形裁剪缓存截图并写入剪贴板（前端只需传 4 个数字，避免大字节经 IPC）。
#[tauri::command]
pub fn clip_region_to_clipboard(
    state: State<'_, ClipState>,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
) -> Result<(), String> {
    let shot = shot_for(&state)?;
    let cropped = crop_region(&shot, x, y, w, h)?;
    let (cw, ch) = cropped.dimensions();
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    cb.set_image(arboard::ImageData {
        width: cw as usize,
        height: ch as usize,
        bytes: std::borrow::Cow::Owned(cropped.into_raw()),
    })
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// UIA 元素级命中的结果（绝对物理像素）。
#[derive(Clone, serde::Serialize)]
pub struct UiaHit {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub name: String,
    /// 控件类型的中文名（“按钮”“编辑框”…），取不到时为空。
    pub role: String,
}

/// UIA 控件类型 → 中文名。
fn control_role(id: i32) -> &'static str {
    match id {
        50000 => "按钮",
        50001 => "日历",
        50002 => "复选框",
        50003 => "组合框",
        50004 => "编辑框",
        50005 => "链接",
        50006 => "图像",
        50007 => "列表项",
        50008 => "列表",
        50009 => "菜单",
        50010 => "菜单栏",
        50011 => "菜单项",
        50012 => "进度条",
        50013 => "单选按钮",
        50014 => "滚动条",
        50015 => "滑块",
        50016 => "微调框",
        50017 => "状态栏",
        50018 => "选项卡",
        50019 => "选项卡项",
        50020 => "文本",
        50021 => "工具栏",
        50022 => "工具提示",
        50023 => "树",
        50024 => "树项",
        50025 => "自定义",
        50026 => "分组",
        50027 => "缩略图",
        50028 => "数据网格",
        50029 => "数据项",
        50030 => "文档",
        50031 => "拆分按钮",
        50032 => "窗口",
        50033 => "面板",
        50034 => "表头",
        50035 => "表头项",
        50036 => "表格",
        50037 => "标题栏",
        50038 => "分隔符",
        _ => "",
    }
}

/// 在指定顶层窗口里做 UIA 元素级命中：从窗口元素出发，每层只沿“包含该点”的子元素
/// 向下走，直到最内层。比 `ElementFromPoint` 快得多，也不受我们自己的置顶覆盖窗影响
/// （后者会挡住全局命中测试，只能拿到覆盖窗自己）。
#[cfg(windows)]
fn uia_hit_test(hwnd: u64, x: i32, y: i32) -> Result<Option<UiaHit>, String> {
    use windows::core::{Interface, BSTR};
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomation2, IUIAutomationElement, TreeScope_Children,
    };

    struct ComInit(bool);
    impl Drop for ComInit {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        // RPC_E_CHANGED_MODE（线程已是 STA）时 UIA 仍可用，只是这次不算我们初始化。
        let _init = ComInit(hr.is_ok());
        let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| e.to_string())?;
        // 避免目标应用无响应时卡死：连接/事务超时各 300ms。
        if let Ok(u2) = uia.cast::<IUIAutomation2>() {
            let _ = u2.SetConnectionTimeout(300);
            let _ = u2.SetTransactionTimeout(300);
        }
        let root = uia
            .ElementFromHandle(HWND(hwnd as usize as *mut std::ffi::c_void))
            .map_err(|e| e.to_string())?;
        let mut cur: IUIAutomationElement = root;
        let (px, py) = (x as f64, y as f64);
        let started = std::time::Instant::now();
        for _ in 0..24 {
            // 整条链路最多 800ms，避免个别控件树过深时拖住悬停
            if started.elapsed() > Duration::from_millis(800) {
                break;
            }
            let Ok(cond) = uia.CreateTrueCondition() else {
                break;
            };
            let Ok(children) = cur.FindAll(TreeScope_Children, &cond) else {
                break;
            };
            let n = children.Length().unwrap_or(0).clamp(0, 512);
            let mut next: Option<IUIAutomationElement> = None;
            for i in 0..n {
                let Ok(child) = children.GetElement(i) else {
                    continue;
                };
                let Ok(r) = child.CurrentBoundingRectangle() else {
                    continue;
                };
                let w = (r.right - r.left) as f64;
                let h = (r.bottom - r.top) as f64;
                if w <= 0.0 || h <= 0.0 {
                    continue;
                }
                if px >= r.left as f64
                    && px <= r.left as f64 + w
                    && py >= r.top as f64
                    && py <= r.top as f64 + h
                {
                    // 同级重叠时后出现的通常更靠上，取最后一个命中的
                    next = Some(child);
                }
            }
            match next {
                Some(child) => cur = child,
                None => break,
            }
        }
        let r: RECT = cur.CurrentBoundingRectangle().map_err(|e| e.to_string())?;
        let mut name = cur
            .CurrentName()
            .map(|b: BSTR| b.to_string())
            .unwrap_or_default();
        // 名字可能是一整段正文：截断，别把长文本塞进 IPC / 尺寸胶囊
        if name.chars().count() > 120 {
            name = name.chars().take(120).collect();
        }
        let ct = cur.CurrentControlType().map(|c| c.0).unwrap_or(0);
        Ok(Some(UiaHit {
            x: r.left,
            y: r.top,
            w: r.right - r.left,
            h: r.bottom - r.top,
            name,
            role: control_role(ct).to_string(),
        }))
    }
}

/// 前端在悬停时调用（异步，避免阻塞主线程）：返回光标处的 UIA 元素矩形/名称。
#[tauri::command]
pub async fn uia_element_at(hwnd: u64, x: i32, y: i32) -> Result<Option<UiaHit>, String> {
    #[cfg(windows)]
    {
        uia_hit_test(hwnd, x, y)
    }
    #[cfg(not(windows))]
    {
        let _ = (hwnd, x, y);
        Ok(None)
    }
}
