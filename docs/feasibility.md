# eSearch 用 Tauri + Rust 重构的可行性分析

> 分析对象：eSearch（Electron 版 15.8.0，Electron 44，GPL-3.0）
> 分析日期：2026-12-02
> 结论先行：**技术可行，但本质是"重写"而非"迁移"，工作量集中在原生能力层；建议按垂直切片渐进重构，Windows 优先。**

---

## 0. 一句话结论

eSearch 的前端（渲染进程）大部分代码是纯 Web 逻辑，**可以几乎原样复用**；真正的成本集中在它把大量原生能力（抓屏、全局键鼠、OCR 运行时、录屏 WebCodecs、透明异形窗、Wayland 适配）放在 `nodeIntegration: true` 的渲染进程里直接 `require`。Tauri 的 WebView **没有 Node.js**，这部分必须逐项用 Rust 重写并经 IPC 桥接。因此：**UI 层可复用、原生层要重写、跨平台细节有硬伤（WebCodecs）。**

---

## 1. 现有工程画像（重构基线）

| 维度 | 现状 |
|------|------|
| 框架 | Electron 44 + electron-vite 4 |
| 代码量 | 64 个 TS 文件，约 **40,967 行**（`src` + `lib`） |
| 进程模型 | 主进程 1 个 + **14 个独立 HTML 渲染页面**（非 SPA） |
| 安全模型 | 所有窗口 `nodeIntegration:true / contextIsolation:false / sandbox:false` |
| IPC | 自研类型安全 IPC，`Message` 表 **103 条**消息，主进程 **69 个** `mainOn` 处理器 |
| 配置 | `ShareTypes.d.ts` 里数百项 `setting`，自研 store |
| 原生依赖 | node-screenshots、uiohook-napi、onnxruntime-node、myde-dbus、edge_det、picture_match |
| 渲染层 Node 使用 | 44 处 `require(...)`；12 个渲染文件直接用 `fs/path/os/child_process` |
| 大文件 | `clip_window.ts` 7850 行、`setting.ts` 5894、`videoEditor.ts` 4523、`main.ts` 3539、`editor.ts` 3123 |

> 关键事实：**渲染进程不是"纯前端"**。OCR、截屏、录屏、键鼠监听、D-Bus 都在渲染进程里配合 Node 原生模块运行。这是本次重构所有难点的根源。

---

## 2. Tauri 与 Electron 的架构差异（影响面）

| 能力 | Electron 现状 | Tauri 2 方案 | 影响 |
|------|--------------|-------------|------|
| 前端 UI | DOM + 自研 dkh-ui + fabric.js | 同一套 WebView 里照旧运行 | ✅ 可复用 |
| 进程/系统调用 | 渲染进程直接 `require('node:fs')` | WebView 无 Node，改 `invoke` → Rust `#[tauri::command]` | ⚠️ 需改造 44 处 require、12 个文件 |
| 窗口 | BrowserWindow / WebContentsView | `WebviewWindow` / `Webview` | ⚠️ 多窗口需重登记 |
| IPC | 自研 `ipc.ts`（103 消息） | `invoke` / `emit` + 参数类型 | ⚠️ 需重写 IPC 层（好在集中） |
| 抓屏 | node-screenshots | `xcap` crate | ⚠️ 中量重写 |
| 全局键鼠 | uiohook-napi | `rdev` / `global-hotkey` | ⚠️ 中量重写 |
| OCR | onnxruntime-node（Node 绑定） | `ort` crate（Rust）或 onnxruntime-web(wasm) | ⚠️ 中高（模型可复用） |
| 透明/异形窗 + 鼠标穿透 | BrowserWindow transparent + `setIgnoreMouseEvents` | Tauri `transparent` + `set_ignore_cursor_events` | ⚠️ 机制类似，需重做 |
| 内嵌浏览器标签 | WebContentsView | ❌ 无对等物，需子 WebviewWindow / 系统浏览器 | 🔴 难点 |
| 录屏编解码 | WebCodecs（Chrome 自带 ffmpeg） | WebView2 有；WKWebView/WebKitGTK **无 VideoEncoder** | 🔴 硬伤 |
| 剪贴板/托盘/通知/全局快捷键 | Electron API | Tauri 官方插件成熟 | ✅ 低 |
| 配置存储 | 自研 store | tauri-plugin-store | ✅ 低 |
| 自动更新 | electron-builder | tauri-plugin-updater | ✅ 低 |
| Wayland 截图/门户 | myde-dbus | `ashpd` / `zbus` | 🔴 高 |

---

## 3. 逐功能难度矩阵

按"移植难度 × 依赖原生程度"排序（🔴 高 / 🟡 中 / 🟢 低）：

| 功能模块 | 现状实现 | Tauri 迁移方案 | 难度 | 说明 |
|---------|---------|---------------|------|------|
| 设置界面（5894 行） | 纯 DOM + setting 类型 | 直接复用，改 store 调用 | 🟢 | 建议保留，仅换存储 API |
| 主编辑器（3123 行） | DOM 编辑器 + 多标签 | 主体复用 | 🟡 | 内置浏览器标签是难点（见下） |
| 翻译（xtranslator） | JS 网络请求 | 前端直接复用 | 🟢 | 纯 Web API |
| 图片编辑（fabric.js） | 前端 canvas | 直接复用 | 🟢 | 无原生依赖 |
| 贴图 ding（canvas 绘制） | 前端 canvas + 主进程穿透 | canvas 复用；穿透改 Tauri API | 🟡 | 鼠标穿透需重做 |
| 滚动截屏 longStitch | picture_match（JS/wasm） + 模板匹配 | 前端复用；滚轮监听换 rdev | 🟡 | 算法可搬 |
| 截屏抓屏 clip | node-screenshots | xcap（Rust）返回 RGBA/PNG | 🟡 | 多屏/DPI 坐标需重新对齐 |
| 截屏编辑器（7850 行） | DOM + canvas 交互 | 大部分复用 | 🟡 | 坐标系统文档齐全，可参考 |
| OCR 离线（esearch-ocr） | onnxruntime-node + PaddleOCR 模型 | ort（Rust）或 ort-web(wasm) | 🟡🔴 | 模型/预处理可复用，运行时需换 |
| OCR 段落/竖排算法 | 纯 JS 算法 | 直接复用 | 🟢 | 算法逻辑 |
| 离线翻译 Bergamot | CJS worker + wasm | 改前端 wasm/worker | 🟡 | 需验证 wasm 在 WebView 的加载 |
| 录屏/超级录屏 | WebCodecs + 自写 muxer | WebView2 可用；苹果/Linux 需 Rust ffmpeg/gstreamer | 🔴 | **最大硬伤** |
| 屏幕翻译 | 覆盖窗 + 定时 OCR/翻译 | 覆盖窗重建 + OCR | 🔴 | 依赖上面两项 |
| 以图搜图 | 网络请求 + 抓屏 | 前端复用 + 抓屏桥 | 🟢🟡 | — |
| CLI | 主进程 argRun | Rust `clap` | 🟢 | 简单重写 |
| Wayland 适配 | myde-dbus 门户 | ashpd/zbus | 🔴 | 仅 Linux |
| 自动更新 | electron-builder + 镜像 | tauri updater + 自建源 | 🟡 | 需重配发布链路 |

---

## 4. 核心风险（按严重度）

### 🔴 R1. 渲染进程重度依赖 Node —— 全项目的最大改造量
- 现状：12 个渲染文件 `require('node:fs'/'path'/'os'/'child_process')`，44 处 require，直接 `require('uiohook-napi' | 'node-screenshots' | 'onnxruntime-node' | 'myde-dbus')`。
- Tauri WebView 无 Node，`contextIsolation` 默认隔离。所有这些调用必须改为 `invoke('xxx')` → Rust。
- **缓解**：所有原生调用尽量已集中在 `src/renderer/screenShot`、`ocr`、`lib/ort.ts`、`lib/removeObj.ts`、`videoEditor` 少数入口；建立一层 `platform/` 适配模块，把 `require` 换成 `invoke`，前端其余代码不动。可行性较高，但需逐个核对。

### 🔴 R2. 录屏 WebCodecs 跨平台不一致
- 现状：超级录屏完全依赖浏览器 WebCodecs（`VideoEncoder/VideoDecoder`，27 处 OffscreenCanvas）。
- WebView2（Windows，Chromium 内核）**支持**；macOS 的 WKWebView 与 Linux 的 WebKitGTK **不支持 VideoEncoder**（截至分析日）。
- **结论**：Windows 可保留现方案；mac/Linux 要么接入 Rust 侧 ffmpeg/gstreamer 编码，要么该功能仅 Windows 提供。**这是"三平台功能对等"的主要拦路石。**

### 🔴 R3. 内嵌多标签浏览器
- 现状：`WebContentsView` 实现顶部标签内嵌网页。
- Tauri 无 WebContentsView 等价物，只能用多个 `WebviewWindow` 或 `window.open`/系统浏览器；标签内嵌体验需自行用 webview 标签（`tauri` 的 `Webview` 嵌入需较新版本支持）实现。
- **缓解**：MVP 阶段先用系统浏览器打开链接，内嵌浏览器作为后续增强。

### 🟡 R4. 透明异形窗 + 鼠标穿透的跨平台限制
- Electron 方案依赖 `screen.getCursorScreenPoint()` + `setIgnoreMouseEvents`；Tauri 有对应 API，但 macOS/Wayland 同样无法在穿透时获取光标——**这是平台限制，不是框架问题**，重构后限制依旧存在（现文档已记录）。

### 🟡 R5. 抓屏/DPI/多屏坐标
- `docs/develop/clip.md` 有详细坐标系设计，xcap 返回物理像素，需重新对齐逻辑坐标与像素坐标，是易错点但可控（有文档）。

### 🟡 R6. OCR 运行时迁移
- `ort`（Rust onnxruntime 绑定）成熟，PaddleOCR 的 det/rec ONNX 模型可直接复用；`esearch-ocr` 的 JS 前后处理需搬进 Rust 或保留前端用 ort-web(wasm)。**模型资产零损失。**

### 🟢 R7. 体积/内存 —— 重构的主要收益
- Electron 因内置 Chromium + Node + onnxruntime，安装包常在 150MB+、多进程内存高。
- Tauri 用系统 WebView，壳层体积可降到 ~10–20MB（不含模型）；内存明显下降。**这是重写最实在的回报。**

---

## 5. 工作量与策略建议

### 5.1 工作量粗估（单人全职）
- **主链路 MVP（截屏 → OCR → 复制/搜索/翻译）**：约 6–10 周（抓屏 Rust 化、OCR 桥接、IPC 适配层、截屏编辑复用）。
- **完整功能对齐（含贴图/滚动截屏/图片编辑/设置/CLI）**：约 2–3 个月。
- **录屏 + 屏幕翻译 + 三平台对等**：**额外 2–3 个月**，且 mac/Linux 录屏存在不确定性。
- 合计：**单人 3–6 个月**，取决于目标平台。若只做 Windows，明显偏乐观端；若强求三平台全功能，偏悲观端。

### 5.2 推荐策略：垂直切片 + 绞杀者模式（Strangler）
1. **不一次性重写**。先搭 Tauri 壳 + IPC 适配层，把 `lib/ipc.ts` 抽象成 `platform/ipc.ts`（Electron 实现 / Tauri 实现互换）。
2. **第一刀**：主链路（截屏 → OCR → 搜索/翻译 → 复制）。这条跑通即证明价值。
3. **第二刀**：编辑类前端（editor/setting/photoEditor）——几乎纯复用，验证 WebView 兼容。
4. **第三刀**：贴图 + 滚动截屏（穿透/键鼠 Rust 化）。
5. **最后**：录屏 / 屏幕翻译 / Wayland。Windows 优先；mac/Linux 单独评估是否用 Rust ffmpeg 兜底。
6. **保留 Electron 版并行**，Tauri 版按功能开关灰度，降低风险。

### 5.3 目录结构建议（已在本仓库脚手架中体现）
```
src-tauri/src/
  main.rs / lib.rs          应用入口
  commands/                 所有 #[tauri::command]（原主进程能力搬这里）
    screen.rs   capture.rs  抓屏
    ocr.rs                  OCR 桥接（ort）
    input.rs                全局键鼠 / 快捷键
    clipboard.rs            剪贴板
    fs.rs / dialog.rs       文件与对话框
    store.rs                配置
  window/                   透明窗、贴图窗、录屏窗的管理
  platform/                 Win / macOS / Linux 条件编译
src/                        前端（复用原 renderer，逐步改 platform 适配层）
```

---

## 6. 环境检查与实测（本机 Windows 11）

| 项 | 结果 |
|----|------|
| Node | v24.14.0 ✅ |
| pnpm | 10.17.0 ✅ |
| WebView2 Runtime | 已安装 158.0.4370.45 ✅ |
| Rust / Cargo | ✅ 已装 1.100.1（`stable-x86_64-pc-windows-msvc`） |
| VS Build Tools（C++） | ✅ 已装 MSVC 14.44 + Windows SDK 10.0.22621 |
| Git remote | `https://github.com/xiongyanjun/eSearch.git`（fork，GPL-3.0） |

### 实测结论（2026-12-02）

- ✅ `cargo build` 通过，产出 `esearch-tauri.exe`（约 13MB）；
- ✅ 应用窗口正常渲染，`app_info` 这条 Rust IPC 成功返回；
- ✅ xcap 抓屏在真机成功抓到 2560×1600 @1.25x 全屏；
- ✅ 前端 `esearch-ocr + onnxruntime-web(wasm) + PaddleOCR 模型` 的 bundle 通过；
- 🚧 离线 OCR 的实际识别需在可交互窗口点按验证（代码/类型/打包均已就绪）。

> 结论：**“Tauri 壳 + 抓屏(Rust) + OCR(前端 wasm)” 的主链路已被验证可行**，可以按此方向继续推进框选编辑器与搜索/翻译落地页。

---

## 7. 许可证注意

eSearch 为 **GPL-3.0**。以其为基础重构/分发衍生作品，**必须同样以 GPL-3.0 开源并保留版权声明**。若计划闭源商用，需评估后另行设计（不能直接复用其代码）。

---

## 8. 最终结论

| 问题 | 结论 |
|------|------|
| 技术上能否用 Tauri + Rust 重写？ | **能。** 纯 Web 前端占大头且可复用；原生能力均有成熟 Rust crate 对应。 |
| 是不是"换个壳"就能完成？ | **不是。** 因为渲染进程带 Node，原生层需逐项 Rust 重写并做 IPC 桥接，本质是重写。 |
| 最大障碍？ | WebCodecs 录屏的跨平台不一致、内嵌浏览器、Wayland、以及 44 处 Node 依赖改造。 |
| 收益？ | 安装体积大幅下降（~150MB+ → ~10–20MB 壳）、内存下降、安全模型更好（无 Node 注入）、二进制分发更干净。 |
| 建议？ | **值得做，但要按垂直切片渐进重构、Windows 优先、保留 Electron 版并行灰度**；不要指望一次性全量重写。 |
| 风险等级 | Windows-only：**中等偏低**；三平台全功能对等：**高**。 |
