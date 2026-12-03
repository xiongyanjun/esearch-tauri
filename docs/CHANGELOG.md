# eSearch · Tauri 开发日志

> 这是开发过程中的历史记录（按时间顺序），保留用于追溯实现细节与踩坑。
> 项目当前能力、构建方式与目录结构见 [README](../README.md)；可行性分析见 [feasibility.md](feasibility.md)。

---

## 为什么不是"换个壳"

eSearch 的渲染进程以 `nodeIntegration: true` 运行，**在渲染进程里直接 `require` 了 `node-screenshots`、`uiohook-napi`、`onnxruntime-node`、`myde-dbus` 等原生模块**（44 处 `require`，12 个文件用 `fs/path`）。
Tauri 的 WebView **没有 Node.js**，所以这部分原生能力必须逐项用 Rust 重写、经 IPC 桥接——本质是**重写原生层、复用前端 UI**。

## 技术映射速查

| Electron 版 | Tauri 版 |
|-------------|----------|
| `node-screenshots` | `xcap`（Rust） |
| `uiohook-napi` | `rdev` / `global-hotkey` |
| `onnxruntime-node` | `ort`（Rust）或 `onnxruntime-web`（wasm） |
| `myde-dbus`（Wayland） | `ashpd` / `zbus` |
| Electron `clipboard` | `tauri-plugin-clipboard-manager` |
| Electron `globalShortcut` | `tauri-plugin-global-shortcut` |
| 自研 store | `tauri-plugin-store` |
| electron-builder | `tauri-plugin-updater` + 打包 |
| WebCodecs 录屏 | WebView2 可用；mac/Linux 需 Rust ffmpeg —— **最大风险** |

## 目录结构

```
esearch-tauri/
├── index.html                主窗入口（验证 Tauri 通路）
├── clip.html                 框选覆盖窗入口
├── src/
│   ├── main.ts               主窗逻辑
│   ├── clip.ts               框选编辑交互（拖拽/移动/缩放/标注/工具栏）
│   ├── ocr.ts                前端离线 OCR（esearch-ocr + onnxruntime-web）
│   └── style.css
├── public/
│   ├── models/ppocr/         PaddleOCR 模型（det/rec/dic）
│   └── ort/                  onnxruntime-web wasm
├── scripts/gen-icon.mjs      生成占位图标
├── scripts/build-win.bat     MSVC 环境构建脚本
├── assets/icon.png
├── src-tauri/
│   ├── Cargo.toml
│   ├── build.rs
│   ├── tauri.conf.json
│   ├── capabilities/default.json
│   ├── examples/capture.rs   xcap 抓屏冒烟测试
│   └── src/
│       ├── main.rs
│       ├── lib.rs
│       └── commands/
│           ├── info.rs       ✅ app_info
│           ├── screen.rs     ✅ 抓屏（xcap）
│           ├── clip.rs       ✅ 覆盖窗/裁剪/剪贴板/保存
│           ├── hotkey.rs     ✅ 全局快捷键（可自定义/持久化）
│           ├── ocr.rs        🚧 Rust 侧 OCR 桩（当前走前端 wasm）
│           └── input.rs      🚧 鼠标/键鼠桩（rdev）
└── docs/feasibility.md
```

## 框选编辑器（clip）

1. 点“框选截图” → Rust 先隐藏主窗、抓取主屏、缓存 → 打开全屏无边框覆盖窗；
2. 前端 canvas 画整屏截图，拖拽新建选区，可移动、八向缩放，实时显示物理像素尺寸；
3. **标注工具**（单行横向工具条，3 组：工具 | 颜色+粗细 | 撤销/重做，贴着选区上方/下方显示）：选择/移动、矩形、箭头、画笔、文字、高亮；6 种颜色、粗细滑块、撤销/重做（Ctrl+Z / Ctrl+Y）；
4. 操作栏在选区另一侧：**复制图片**（唯一主按钮，含标注，写剪贴板）/ **提取文字**（识别完退出全屏，主窗切到「识别结果」视图左图右文展示）/ **AI 识图**（把选区图像发给视觉大模型识别，回答显示在选区旁）/ **保存**（`Pictures/esearch-clip-*.png`）/ **取消**；`Enter` 确认、`Esc` 取消、双击复制。
5. **打开覆盖窗即后台预加载 OCR 模型**（`prewarmOcr()`，`clip.ts`）：不用等点了「OCR」才首次加载模型，框选完基本可即时识别。底部状态条依次提示「后台加载 OCR 模型…」→「OCR 已就绪」。


> ⚠️ 连点去重：`open_clip` 用 `ClipState.opening`（`AtomicBool`，`swap` 抢占 + RAII 复位）串行化；否则快速连点托盘会并发建同一个 `clip` 标签窗口 → 报错 / 主线程 `build()` 互等卡死。

> ⚠️ 高 DPI：canvas 必须按 `devicePixelRatio` 把缓冲区开到**物理像素**（`innerWidth*dpr`），CSS 尺寸设成视图尺寸、绘制时 `setTransform(dpr,...)`；否则 125% 缩放下截图会被“缩→放”两次重采样发虚。

> ⚠️ 踩坑记录：`start_clip` **必须是 `async` 命令**。同步命令在 Tauri 中跑在主线程，而
> `WebviewWindowBuilder::build()` 内部会 `run_on_main_thread` 再阻塞等待，主线程自等会**死锁**
> （现象：只抓到屏、覆盖窗永不出现）。另外覆盖窗先建小窗再进全屏，canvas 需监听 `resize` 重设尺寸。

> 多显示器：现在是**一个覆盖整个虚拟桌面的覆盖窗**（见「跨屏单窗口 + 应用内部区域」），DPI 混排也能正确覆盖、选区可跨屏；悬停还会用 **UIA** 细化到元素级（见「UIA 元素级识别」）。

### 打开延迟与闪烁优化（2026-12-02）

针对“启动截屏有零点几秒等待、屏幕闪一下”，做了这几处改动（实测各步骤耗时定位了真正的大头）：

1. **覆盖窗创建即整屏逻辑尺寸/位置**（`inner_size(w/scale, h/scale)` + `position(...)`），不再从默认 800×600 再 `set_fullscreen` —— 消除明显的“窗口跳变”闪烁。
2. **开机预建一个隐藏的整屏覆盖窗并常驻复用**：`setup` 里 `spawn` → `precreate_clip`（worker 线程建窗）；关闭时用 `hide` 而非 `close`，下次只“换图 + show”（Rust `emit_to("clip","clip-show")`，前端 `listen` 后 `openShot()` 重置并载入新图）。省掉每次新建 WebView2。
3. **截图走原始 RGBA，彻底去掉 PNG 编码**：`ClipShot` 存 `rgba: Vec<u8>`；`get_clip_image_rgba` 返回 `tauri::ipc::Response`，内容 `[w LE][h LE][RGBA...]`；前端 `new ImageData → createImageBitmap` 直接绘制。**实测 PNG 编码约 216ms、抓屏约 212ms**——去掉编码这一步是大头（≈16MB 原始像素走本地 IPC 比编码+解码更快）。
4. **隐藏主窗后等待约 130ms 再抓**（Windows 隐藏有淡出动画，太快会把主窗截进画面；实测 130ms 已能正确排除主窗）。抓完**不立刻恢复主窗**（否则托盘隐藏态下主窗会“弹出来一下”），而是由覆盖窗接管；结束时按“打开前主窗是否可见”（`ClipState.main_was_visible`）决定是否恢复——可见才恢复，托盘隐藏态保持隐藏。另用 `ClipState.open_token` 作废过期的“兜底延迟显示”任务，避免关闭覆盖窗后又被兜底 reload 弹回来。
5. **去掉 debug 版的黑框 CMD 窗口**：`main.rs` 改为无条件 `#![windows_subsystem = "windows"]`（原来仅 `not(debug_assertions)` 时生效，故 debug exe 会弹控制台）。

实测（2560×1600@1.25）：从触发到覆盖窗可交互 **≈0.40~0.45s**（原来约 0.75~0.8s）；抓屏原始 RGBA≈16.4MB；抓图已正确排除主窗、无控制台窗口。剩余耗时主要是 **`xcap` 抓屏本身 ~212ms**（每次重新初始化捕获会话，属库层面，暂难再压）。

### 修复：应用内「框选截图」按钮触发时，截图残留主窗关闭淡出残影（2026-12-02）

现象：从**主窗界面点「框选截图」**时，抓到的图里会出现主窗半透明的“关闭动画残影”。原因：这条路径上主窗此刻是**可见**的，`hide()` 会播放约 200ms 的 DWM 淡出动画，而抓屏只等了 130ms，于是把**淡出一半的主窗**截了进去（托盘/全局热键场景主窗通常已隐藏，故不明显）。

修复：对主窗调用 Win32 `DwmSetWindowAttribute(hwnd, DWMWA_TRANSITIONS_FORCEDISABLED=3)`（`clip.rs::disable_window_transitions`，用 `#[link(name="dwmapi")]` 原始 FFI，Windows 下 `window.hwnd()` 取句柄），**关闭该窗口显示/隐藏的 DWM 过渡动画** → `hide()` 瞬时完成，既消除残影，也**不增加延迟**（仍等 130ms）。若该调用失败且抓屏前主窗可见，则退回等待 **320ms** 覆盖淡出。真机验证：修复前覆盖窗截图里能看到主窗 UI 的半透明残影，修复后同一区域干净；日志出现 `[dwm] disable transitions hr=0`（S_OK）。

### 修复：每次开始截图时屏幕闪一下（2026-12-03）

现象：每次打开框选覆盖窗，屏幕会闪一下。

定位：新增临时诊断脚本（验证后已移除）（用 xcap 的 **DXGI 录屏 60fps** 录屏幕中心区域，逐帧输出平均亮度，突变时存 PNG）。配合 CDP 触发框选实测：平均亮度 **28 → 62 → 28**，只持续 **1 帧（≈16ms）**，保存下来的那一帧是**桌面壁纸**——说明是 `show_clip_window` 里 `set_fullscreen(true)` 触发的 **Windows 全屏切换过渡**。

修复：覆盖窗创建时（`precreate_clip` 与首次现建路径）也调用 `disable_window_transitions`，关闭**覆盖窗自身**的 DWM 过渡；`set_fullscreen` 保留（否则窗口盖不住任务栏）。验证：同一 60fps 抓帧流程下亮度只剩「主窗隐藏」的正常变化，无壁纸尖峰；窗口复用第二次打开同样无闪烁。另：xcap 未启用 `wgc` feature，抓屏走 **GDI BitBlt**，不存在 Windows 捕获黄框问题；`main.rs` 增加了只转发 xcap 日志的轻量 logger 便于排查。

### 修复：再次截图时会闪一下「上一次的截图」（2026-12-03）

现象：覆盖窗是**预建后 hide 复用**的，每次开始截图的一瞬间会闪出上一张截图（第一次打开则闪出占位底图）。

原因：隐藏的窗口会保留**最后一次合成出来的画面**，`show()` 时先把这一帧呈现出来，下一帧才轮到新绘制的内容；而窗口隐藏期间页面不会重绘，所以那“最后一帧”就是上次留在画布上的截图。

修复（`src/clip.ts` / `clip.html`）：
- 新增全屏纯色遮罩 `#veil`（`--bg`，z-index 999），**页面加载时默认显示**；关闭时先铺遮罩、等两帧（`requestAnimationFrame` ×2，兜底 120ms）确认已绘制再 `close_clip_window` —— 窗口的“最后一帧”变成纯色底而不是截图。
- 打开时**先**载入并绘制新截图（此时遮罩还在），**再**撤遮罩、**最后** `show()`；顺序颠倒会让隐藏窗口先重绘成画布里的旧截图，`show()` 时正好闪它。
- 验证：新增逐帧录制脚本（验证后已移除）（DXGI 60fps 逐帧存 PNG），用一块纯白置顶窗口当“标记”：第 1 次截图含白窗 → 关掉白窗 → 第 2 次截图。修复前第 2 次打开会录到一帧纯白（旧截图），修复后该帧变为遮罩纯色（平均亮度 16.7），旧截图不再出现；首次打开也不再闪占位底图。

## 截图界面 UI/UX 优化（第一版，2026-12-03）

> 注：本节的 `#3b82f6` 配色与“浅色强调”按钮已被下方「Apple HIG 全界面重构」取代；工具条贴选区、尺寸胶囊等交互结构保留。

对框选覆盖窗做了整体视觉与交互打磨（设计依据：Material/HIG 的 4/8px 间距与 ≥32–36px 点击目标、WCAG AA 对比度、识别优先于记忆、明确的 hover/active/focus 状态、上下文工具栏）：

- **设计令牌**：统一颜色/圆角/阴影/字体变量（`clip.html :root`）；面板统一毛玻璃 + 描边 + 投影，accent 统一为 `#3b82f6`。
- **工具面板**：改用清晰的 **SVG 图标**（不再用字符字形），按钮 36×36 命中区，hover/active/选中态与悬浮 tooltip（含快捷键）；颜色改为圆形色板（选中白描边 + 蓝外环）；粗细改为横向滑杆。**单行横向排列，并贴着选区显示**（优先在选区上方居中，上方放不下自动翻到下方；`positionTools()`）。
- **选区视觉**：**1px 细描边**（去掉发光）+ **圆形手柄**（更易抓取）；尺寸标注已移除。
- **操作栏**：跟随选区、主次分明——复制图片（实心主按钮）/ 提取文字（浅色强调）/ AI 识图（浅色强调）/ 保存（中性）/ 取消（幽灵危险色）；**与工具条分居选区两侧**（工具在上则操作栏在下，反之亦然）；工具条与操作栏都与选区**水平居中**，三条中线对齐；屏幕边缘放不下时叠放在工具条外侧（左边对齐工具条），避免重叠。
- **提示条**：已移除（2026-12-03）；覆盖窗不再显示状态提示条，快捷键仍可用（工具 tooltip 保留）。
- **快捷键**：新增工具键 `V/R/A/P/T/H`、方向键微调选区（`Shift` 每次 10px）、`Ctrl+C` 复制、`Ctrl+S` 保存（原有 `Enter / Esc / 双击 / Ctrl+Z / Ctrl+Y` 保留）。
- **文字模式 / AI 面板 / 右键菜单 / 状态提示**：统一令牌与圆角；右键菜单加图标；AI 面板加「AI」徽标、加载转圈与滚动条美化；**AI 回答面板贴着选区显示**（优先选区右侧，放不下翻到左侧，再不行贴内右侧）；支持 `prefers-reduced-motion`。
- 验证：Vite 预览 + 真机覆盖窗截图确认布局；工具快捷键（R/A/V）切换正常；复制/提取/保存/AI 的功能逻辑未改。

## Apple HIG 全界面重构（2026-12-03）

依据 GitHub 上的 **apple-design-skill**（`dickwu/apple-design-skill`，基于 Apple HIG 的跨平台设计审查/改进 skill，明确支持 Tauri），按其“设计改进模式”对主窗与框选覆盖窗做了一次整体重构。加载的参考页：`accessibility` / `layout` / `typography` / `color` / `designing-for-macos` / `cross-platform`，以及 `settings` / `windows` / `buttons` / `materials` / `motion` / `writing` / `liquid-glass`。

- **设计令牌**（`src/style.css` + `clip.html :root`）：颜色改为语义命名（`--bg` / `--surface` / `--label` / `--label-2` / `--separator` / `--accent` …），同时提供浅色与深色值，默认跟随系统，设置里可手动选「系统 / 浅色 / 深色」；主窗浅色用 `#F2F2F7 / #FFFFFF / #0071E3`，深色用 `#1C1C1E / #2C2C2E / #0A84FF`；覆盖窗浮层使用同主题玻璃（内容层仍是截图）。字体统一系统栈（Windows 上落到 Segoe UI Variable / 微软雅黑）。
- **主窗**：只保留一条窗口控制栏（420×44）：左侧扫描框 logo +「eSearch」，右侧「截图」主按钮（tooltip 显示当前全局热键）、设置齿轮、最小化、关闭；不再有内容区。删除脚手架内容：环境 JSON、抓屏/OCR 示例按钮、日志、截图墙、说明卡、「Tauri + Rust」标签。
- **设置**：由标题栏齿轮 / `Ctrl+,` 打开（520×620；最初内嵌 sheet，后拆成独立窗口，最终合并回主窗成为设置视图，见下文）。只展示真正需要用户决定的配置：**外观**（系统 / 浅色 / 深色）、**快捷键**（录制/修改，立即生效）与 **AI 服务**（API 地址 / 密钥 / 模型 / 系统提示词）。识图提示词不出现在界面里；保存时读取 `llm.json` 的现有值并原样保留，识图提示词留空则用 Rust 内置默认。改动 500ms 防抖**自动保存**，不再需要「保存配置」按钮；密钥字段可「显示/隐藏」，并注明明文存储。
- **框选覆盖窗**：玻璃只用在浮动功能层（工具条 / 操作栏 / 提示 / 菜单 / AI 面板），内容层不铺玻璃；圆角同心（外 14 = 内 8 + 内边距 6）；工具条收敛为 3 组（工具 | 颜色+粗细 | 撤销/重做）；选中工具改为 accent 浅底 + accent 图标，不再整块实心蓝；操作栏只保留**一个**主按钮「复制图片」，提取文字 / AI 识图 / 保存为中性按钮，取消为危险色文字；尺寸胶囊固定画在选区内部左上角，避免与上方工具条重叠；色板加细描边，黑色/白色在深色玻璃上仍可辨认。
- **可访问性**：正文 ≥12px、桌面控件 ≥28px 命中区、键盘焦点环、`aria-pressed`（工具/色板）、`aria-label`、对话框焦点圈定；对比度按 WCAG AA 校准（深色正文 `#F5F5F7` ≈14.6:1、次级 `#AEAEB2` ≈7.7:1；浅色次级 `#6E6E73` ≈4.6:1；主按钮白字加粗 ≥3:1）；支持 `prefers-reduced-motion`、`prefers-reduced-transparency`（面板退回不透明）、`prefers-contrast: more`（描边/次级文字加强）。
- **验证（真机）**：420×44 控制栏浅色/深色；设置以独立 520×620 窗口打开、主窗尺寸不变，关闭后主窗仍是 420×44；设置自动保存回填、Esc/`Ctrl+,`、快捷键录制中 Esc 不误关窗口；覆盖窗框选、工具选中态、尺寸胶囊、右键菜单、文字模式顶部条；`scripts/build-app.bat` 构建通过。

### 后续调整（2026-12-03）：控制栏主窗 / 主题选择 / 文字选中即复制

- **控制栏主窗**：主窗只剩一条 420×44 的窗口控制栏，截图按钮直接放在栏内；不再有单独的内容页。设置最初是主窗内临时放大的 sheet，后已拆成独立窗口（见下一条）。
- **主题选择**：设置 › 外观 新增「系统 / 浅色 / 深色」分段控件。选择存 `settings.json` 的 `theme` 字段（`hotkey` 用读-改-写保留），Rust 保存后广播 `theme-changed`，主窗与覆盖窗**实时同步**；首帧由 `index.html` / `clip.html` 的内联脚本按 `localStorage` 缓存解析，避免启动闪一下系统外观。
- **覆盖窗浅色材质**：新增浅色玻璃令牌（`--glass` / `--panel` / `--popover` / `--fill` / `--swatch-ring` 等），工具条、操作栏、右键菜单、AI 面板、文字条都随主题切换；选区描边/手柄从 CSS `--accent` 取值（浅色 `#0071E3`、深色 `#0A84FF`）。选区外的压暗层和截图内容始终不变。
- **恢复系统提示词**：AI 服务里重新提供「系统提示词」多行输入，自动保存进 `llm.json`；识图提示词仍不展示、保存时原样保留。
- **提取文字后选中即复制**：进入文字模式后顶部提示「在图上拖选文字即可复制」；松开鼠标若有选中文字，立即写入剪贴板并在底部状态条提示「已复制 N 字」。右键菜单仍保留「复制选中文字 / 复制全部文字 / AI 提问」。
- **验证（真机）**：系统 / 浅色 / 深色三态切换，主窗与覆盖窗同步；重启后主题保持；系统提示词回填且自动保存；文字模式选中后状态条显示复制字数；420×44 控制栏与设置放大/恢复均正常。

### 后续调整（2026-12-03）：独立设置窗口 / 框选不再显示 UIA 元素信息

- **设置拆成独立窗口**：`settings.html` + `src/settings.ts` 作为独立页面，由 Rust 命令 `open_settings_window` 用 `WebviewWindowBuilder` 新建 label `settings` 的 520×620 无边框窗口（已存在则 `show()` + `set_focus()`，不重复创建）。主窗**不再**放大/还原，永远是 420×44；`Ctrl+,` 与齿轮都走这个命令。关闭设置窗口只关它自己，主窗不受影响。
- **共享代码**：主题解析/首帧缓存、快捷键显示、LLM 配置类型抽到 `src/shared.ts`，控制栏与设置窗口共用；`settings.html` 里也有同样的内联主题脚本，避免首帧闪白/闪黑。
- **框选不再显示 UIA 元素信息**：UIA 仍用于把悬停选区细化到元素级（尺寸更准），但界面上不再显示元素名/控件类型。
- **框选不再显示任何尺寸/标题**（同轮追加）：尺寸胶囊整体移除——选区上只画选框、手柄和压暗层，悬停与手动画框都不显示 `宽 × 高` 或窗口标题。
- **工具条 / 操作栏 / 选区对齐**（同轮追加）：`positionBar()` 原来把操作栏**右边缘**贴到选区右边缘，与居中的工具条视觉不齐；改为与工具条一致——在选区上**水平居中**（`rect.x + (rect.w - bw) / 2`，再夹到屏内 8px），提示条、工具条、选区、操作栏四条中线一致。
- **提示条已移除 / 浮动面板不跨屏**（同轮追加）：提示条原来 `position: fixed` 固定在整个虚拟桌面顶部居中，改成贴选区后仍嫌多余，最终按用户要求**整条移除**（`clip.html` 的 `#hint` DOM + CSS、`clip.ts` 的 `updateHint()` / `positionFloat()` / `cursorCss` 全部删除）；`clip.ts` 恢复独立的 `positionTools()`（工具条贴选区上方或翻下方），操作栏仍在另一侧。Rust `get_clip_windows` 保留 `displays`（各显示器物理矩形），前端换算成 CSS 后 `monitorOf(rect)` 取与选区重叠面积最大的那块屏，工具条/操作栏的 `left/top` 都夹在这块屏内，不跨到另一块显示器。
- **抓屏时隐藏设置窗**：`open_clip` 打开覆盖窗前记录设置窗口可见性并隐藏（同时禁用 DWM 过渡，避免残影），结束/取消框选后按原状态恢复，设置窗口不会出现在截图里。
- **验证（真机）**：主窗 420×44 不变；齿轮 / `Ctrl+,` 打开 520×620 独立窗口，再点只聚焦不重复创建；关闭后主窗尺寸不变；主题三态切换同步主窗/设置/覆盖窗；修改热键后控制栏 tooltip 即时更新；框选悬停/锁定选区均无尺寸与标题文字；提示条已完全移除（DOM 里 `#hint` 不存在）；工具条/操作栏与选区水平居中；下屏顶边选区工具条/操作栏仍留在下屏不跨屏；框选期间设置窗口不在窗口列表中、Esc 取消后恢复；`scripts/build-app.bat` 构建通过。

> 注：这里的独立设置窗口、以及下一节的独立识别结果窗口，随后都合并回了主窗（见「截图 / 设置 / 识别结果合并为主窗多视图」）。

### 后续调整（2026-12-03）：提取文字 → 识别结果独立窗口

- **退出全屏、结果进独立窗口**：「提取文字」识别完成后不再停留在覆盖窗进入文字模式，而是关闭覆盖窗、打开独立「识别结果」窗口（`result`，1040×680）：**左边框选图片、右边识别文字**，顶栏「N 行 · M 字」+「AI 提问」「复制文字」，文字可原生选中；`Esc` / × 关闭。
- **实现**：新增 `src-tauri/src/commands/result_window.rs`（`show_ocr_result` / `get_ocr_result` + `OcrResultState`），`result.html` / `src/result.ts` / `style.css` 的 `.result-*`；`doExtract()` 生成 PNG data URL + 文字后 `invoke("show_ocr_result")` 再 `closeOverlay()`。窗口复用（`emit_to("result","ocr-result")` 后重拉数据）、主题同步（`get_theme` + `theme-changed`）均已接好。
- **抓屏时隐藏/恢复结果窗口**：`ClipState.result_was_visible` 与设置窗口同一套 `restore_aux_windows`；结果窗口开着时主窗只显示不抢焦点，焦点留给结果窗口。
- **验证（真机）**：选区 → 提取文字（19 行 / 190 字）→ 覆盖窗关闭、结果窗口打开，左图右文；深/浅主题同步；`Esc` 关闭结果窗口；结果窗口开着时再抓屏，窗口被隐藏、取消后恢复且获得焦点；主窗仍 420×44。

### 后续调整（2026-12-03）：截图 / 设置 / 识别结果合并为主窗多视图

- **一个窗口三种视图**：主窗（`main`）默认仍是 420×44 控制栏；点「设置」或 `Ctrl+,` 时同一窗口展开为 520×620 的设置视图；「提取文字」完成后同一窗口展开为 1040×680 的识别结果视图。设置「完成 / ×」缩回进入前的视图，结果视图按 Esc 缩回控制栏，并恢复展开前控制栏在屏幕上的位置。全屏框选覆盖窗保持独立，仅截图时出现。
- **实现**：`index.html` 内三个视图（`#titlebar` 控制栏 / `#view-result` / `#view-settings`），用 `[hidden]` 切换；Rust 命令 `resize_main(view)`（`commands/main_window.rs`）负责 set_size + center，并记住控制栏位置（`MainViewState`），避免前端窗口 API 授权。`open_settings_window`、`settings.html`/`settings.ts`、`result.html`/`result.ts` 删除；设置逻辑进 `settings-view.ts`，结果逻辑进 `result-view.ts`。
- **图片上依旧能拖选文字**：结果视图左侧图片上重新叠了透明文字层（`OcrLine` 包围盒随 `show_ocr_result` 传到主窗），按显示尺寸等比缩放，拖选即自动复制；右侧文字右键弹菜单「复制选中文字 / 用选中文字问 AI / 复制全部文字」，AI 回答显示在右栏下方。
- **抓屏流程简化**：设置/结果都在主窗内，`open_clip` 只需隐藏主窗；不再有 `settings_was_visible` / `result_was_visible` 与辅助窗口恢复逻辑。结果视图开着时截图，主窗隐藏、结束后原样恢复并聚焦。
- **验证（真机）**：控制栏 420×44 ↔ 设置 520×620 ↔ 结果 1040×680 切换与位置恢复；真实框选→提取文字进入结果视图（左图右文、文字层对齐、拖选自动复制）；右键菜单 Esc 只关菜单；结果视图开着时再截图并取消后恢复；Ctrl+, 从结果视图进设置再返回结果；`scripts/build-app.bat` 构建通过。

### 后续调整（2026-12-03）：识别结果视图复用主控制栏

- **同一条控制栏**：`#titlebar` 提到 `body` 层，成为控制栏视图与识别结果视图**共用的 DOM** —— 同一个 eSearch 标识、截图按钮（含当前热键 tooltip）、设置齿轮、分隔线、最小化、关闭到托盘，样式与行为完全一致；结果视图不再有自己的标题头/关闭按钮。设置视图仍隐藏这条栏、用自己的「设置 / × / 完成」标题头。
- **交互一致**：结果视图里点「截图」直接框选（主窗隐藏、取消后回到结果视图并聚焦）；齿轮进设置、完成后回到结果视图；`×` 关闭到托盘；`Esc` 缩回 420×44 控制栏（右键菜单开着时 Esc 只关菜单）。
- **最小化后可恢复**：控制栏和结果视图都能最小化，而 `plugin:window|unminimize` 未在授权里，改由 Rust 在托盘「显示主窗口」与 `show_ocr_result` 里调用 `w.unminimize()` 再 `show()`，最小化过的窗口也能正常回来。
- **验证（真机）**：控制栏 420×44 与结果 1040×680 顶部控制栏外观/按钮一致；结果视图齿轮→设置 520×620（控制栏隐藏）→完成→回结果；结果视图点截图→取消→回结果并聚焦；Esc→420×44 控制栏；`scripts/build-app.bat` 构建通过。

### 后续调整（2026-12-03）：识别结果布局以图片为主

- **图片栏约占 2/3 宽**：`.result-body` 两栏从 `1fr : 1fr` 改为 `minmax(0, 2fr) minmax(300px, 1fr)` —— 1040 宽时图片 667px、文字 333px；窗口拉宽时多出的空间主要给图片，文字栏保底 300px 不会被挤没。
- **更紧凑的留白**：两栏间距 14px→12px，外层内边距 14/16→12/14，图片容器内边距 10px→8px，同样的窗口里图片实际显示面积更大。
- **验证（真机）**：1040×680 结果视图实测图片栏 667px / 文字栏 333px（2:1），透明文字层仍按图片缩放对齐（3 个 span 位置正确）；`scripts/build-app.bat` 构建通过。

## 自动框选窗口（2026-12-03）

打开框选覆盖窗后，**鼠标移到哪个应用窗口上，选区就自动贴到那个窗口**，不用再手动画框。

- **悬停**：选区跟随光标所在窗口（按 z 序取最前面的那个），其余区域压暗；选区上不再显示标题/尺寸文字（尺寸胶囊已移除）。**悬停阶段不显示工具条/操作栏**（只画选框），单击锁定或拖出选区后才出现，避免鼠标划过窗口时工具乱闪。打开瞬间按当前光标位置先框好，不必先动鼠标。
- **单击**：锁定该窗口，回到普通框选交互（拖动调整、八向缩放、标注、`Enter` 复制）。
- **拖动**：按住移动超过 3px 即退出自动模式，改为手动画框；单击空白处清空选区后自动模式恢复。
- **实现**：`start_clip` 抓屏的同时用 Win32 `EnumWindows` 采集可见顶层窗口 —— `DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS)` 取精确边框（去掉不可见的缩放边框）、`DWMWA_CLOAKED` 过滤虚拟桌面里的 UWP 窗口、按 `WS_EX_TOOLWINDOW` 与 `Progman/WorkerW/Shell_TrayWnd/...` 类名过滤工具窗口与桌面/任务栏、排除本进程窗口；坐标换算成相对主显示器的物理像素后存进 `ClipState.windows`。`get_clip_windows` 同时返回 `GetCursorPos` 的光标位置；前端 `loadWindows()` 按 `scale` 换成 CSS 坐标，`updateHover()` 做命中测试，只在悬停窗口变化时重绘。
- **验证（真机）**：开两个 WinForms 测试窗口 A/B，窗口列表按 z 序返回 `["Test Window A", "Test Window B", "Claude"]`；悬停 B 时只有 B 不压暗、胶囊显示「Test Window B 607 × 366」；单击后提示切换为「拖动调整」且移动鼠标不再改选区；点空白处后提示恢复「鼠标移到窗口上自动框选」，再移入窗口又重新选中。

## 跨屏单窗口 + 应用内部区域（2026-12-03）

**跨屏**：整个虚拟桌面只用一个覆盖窗（label `clip`），几何 = 所有显示器并集的**物理像素**（本机 2560×3040 @ (0,-1440)），截图也拼成一张虚拟桌面图 —— 鼠标拖动可以自然跨过显示器边界，选区、复制、OCR、AI 识图都能跨屏。

- 启动时 `precreate_clip` 按 `Monitor::all()` 的并集预建隐藏覆盖窗；打开时若显示器重排就重新定位。
- **DPI 坑**：跨屏窗口横跨不同 DPI 的显示器时，Windows 会在移动窗口后**异步**发 `WM_DPICHANGED`，并按“逻辑尺寸不变”重新缩放窗口。若在 DPI 切换前就 `set_size`，窗口会变成 1.25 倍大（本机实测 3200×3800），截图右下角被裁掉。`pin_geometry()` 先定位，轮询 `scale_factor` 等到预期 DPI 稳定，再按 `PhysicalSize` 钉一次尺寸。
- **截图**：依次抓每块屏（xcap 捕获会话不能并行，两块屏约 ~450ms），逐行拷进虚拟桌面大小的 RGBA 缓冲（2560×3040×4 ≈ 31MB）；`get_clip_image_rgba` 直接借锁里的数据拼包返回，不再多复制一份。
- **坐标**：`ClipState.windows` 存**绝对物理坐标**；`get_clip_windows` 同时返回虚拟桌面原点 `origin`。前端用 `(x-origin)/scale` 换成覆盖窗内 CSS 坐标（scale = 底图宽 / innerWidth = 1.25）。
- **盖住任务栏**：覆盖窗是普通置顶窗（不再 `set_fullscreen`，跨屏全屏无意义）。`show()` 后再 `SetWindowPos(HWND_TOPMOST)` 提到置顶带最上面；实测任务栏位置 `WindowFromPoint` 返回的是覆盖窗，截图里看到的任务栏是冻结画面。
- **焦点/OCR**：只有一个 WebView2，打开即获得焦点、直接预热一份 OCR 模型（不再有多窗抢焦点/多份模型的问题）；关闭时铺纯色遮罩再 hide（复用窗口不闪旧图）。
- **应用内部区域**：枚举顶层窗口时同时 `EnumChildWindows` 采集其子窗口（面板/内容区/控件），按 `GetParent` 深度排序（深→浅），前端命中测试取第一个包含光标的子窗口；同一块区域的多层包装（如 `SHELLDLL_DefView → DirectUIHWND`）只保留最内层，内层没标题时借用外层的友好标题。过滤 `Intermediate D3D Window`/`Chrome_WidgetWin_0` 等 Chromium 合成器辅助窗口；`Chrome_RenderWidgetHostHWND`/`SHELLDLL_DefView` 等映射为「内容区」，`TITLE_BAR_SCAFFOLDING_WINDOW_CLASS` →「标题栏」等。

## UIA 元素级识别（2026-12-03）

悬停在窗口上时，在 HWND 子窗口的基础上再用 **UI Automation** 细化到“元素级”（按钮/列表项/编辑框/分组…），鼠标停下约 70ms 后更新。

- **为什么不用 `ElementFromPoint`**：覆盖窗是置顶全屏窗，全局命中测试只会返回覆盖窗自己（实测 `AutomationElement.FromPoint` 返回 `Tauri Window`）。改为从**目标窗口的 UIA 元素**出发做“引导下降”：`ElementFromHandle(hwnd)` → 每层 `FindAll(TreeScope_Children)`，只沿包含光标的子元素往下走，直到最内层。
- **实现**：`uia_element_at(hwnd, x, y)`（async 命令，跑在 worker 线程，不阻塞主线程）。每次调用 `CoInitializeEx(MTA)` + `CoCreateInstance(CUIAutomation)`，`IUIAutomation2` 把连接/事务超时都设为 300ms，整条链路最多 24 层 / 800ms / 每层 512 个子元素，避免目标应用无响应时卡住；返回绝对物理像素矩形 + 元素名 + 控件类型中文名（`control_role`）。实测 Chromium 窗口 15 层约 57ms。
- **前端**：`mousemove` 时先贴到 HWND 子窗口（即时），同时 70ms 防抖发起 UIA 查询（代际号丢弃过期结果）；只接受“包含光标且比当前框更小”的元素；光标仍停在该元素内时保持不动，移出后再回到窗口/子窗口。UIA 只用于细化选区，**框选界面上不显示元素名称/控件类型，也不显示尺寸**。
- **验证（真机）**：悬停命中主屏 Claude、副屏微信、副屏资源管理器的元素级区域（选区细化正确）；悬停阶段工具条/操作栏均不显示，单击后出现。

### 跨屏与 UIA 的真机验证（2026-12-03）

- 从副屏按住拖到主屏：选区跨两块屏，工具条在上方（副屏）、操作栏在下方（主屏）；`Enter` 复制出的剪贴板图片 500×1625，内容上半是副屏微信、中间是副屏任务栏、下半是主屏 Claude。
- 悬停即框选（含子窗口/UIA 元素），单击锁定后才出现工具条/操作栏；`Esc` 关闭并恢复主窗；再次打开显示新截图、不闪旧图。

## 提取文字（主窗「识别结果」视图）

- 框选后在操作栏点「**提取文字**」：对选区跑离线 OCR（逐行结果），完成后**直接退出全屏覆盖窗**，主窗切到「识别结果」视图（1040×680，可缩放）。
- 左侧是本次框选图片（PNG，含标注），上面叠着**透明文字层**：每行 span 按 OCR 包围盒等比缩放贴合图片字符，可**拖选文字**，松开即自动复制；右侧是识别文字：顶栏「N 行 · M 字」+「AI 提问」「复制文字」，正文可原生选中，右键菜单「复制选中文字 / 用选中文字问 AI / 复制全部文字」。顶部是**与控制栏同一条**（`#titlebar`）的截图 / 设置 / 最小化 / 关闭到托盘；`Esc` 回到 420×44 控制栏。
- 再次提取时直接刷新同一视图：Rust 把图片、文字与逐行包围盒存进 `OcrResultState`，`emit_to("main", "ocr-result")` 通知前端重拉 `get_ocr_result`，刷新图片/文字层并收起上次的回答。
- 实现：`src-tauri/src/commands/result_window.rs`（`show_ocr_result` / `get_ocr_result`）、`index.html` 的 `#view-result` + `src/result-view.ts` + `src/style.css` 的 `.result-*`；`clip.ts` 的 `doExtract()` 在 OCR 完成后 `exportCanvas().toDataURL("image/png")` + `invoke("show_ocr_result", { image, text, lines })`，再 `closeOverlay()`。
- 覆盖窗里的旧文字模式代码保留在 `clip.ts`，但「提取文字」不再进入该模式。


### 提取文字性能优化：WebGPU 后端 + 进度反馈（2026-12-02）

「提取文字」原来用 onnxruntime-web 的 wasm 后端，2560×1600 整屏 42~48 行要 **≈8.4s**，等待明显。优化两处：

1. **切到 WebGPU 执行后端**：`src/ocr.ts` 改 `import * as ort from "onnxruntime-web/webgpu"`，`ortOption.executionProviders = ["webgpu","wasm"]`（WebGPU 不支持的算子自动回退 wasm）；整体初始化失败再回退纯 `["wasm"]`。本机 WebView2 支持 `navigator.gpu`；但因未跨源隔离、`SharedArrayBuffer` 不可用，wasm 线程池用不上，**WebGPU 是唯一可用加速器**。实测同区域 **≈8.4s → ~1.7~3.2s（约 2.5~5×）**，识别文字一致（逐行 42~48 行）。
   - 注：在没有 WebGPU 的机器上会自动回退 wasm（仍约 8s）；此时可再考虑换更小模型 / 降低 `det.ratio`。
2. **逐行进度反馈**：把 `esearch-ocr` 的 `det.on` / `rec.on` 回调接到状态条——「检测文字区域…」→「识别中 k/N」，不再像卡死。`ocr.ts` 暴露 `setOcrProgress(cb)`，`clip.ts` 的 `doExtract()` 注册并在 `finally` 清除。

## 大模型（AI 提问）

- **设置 › AI 服务**：填 **API 地址**（OpenAI 兼容，如 `https://api.openai.com/v1`）、**API 密钥**、**模型名称**、**系统提示词**（用于文字提问，可留空）；改动 500ms 防抖自动保存到 `%APPDATA%/com.esearch.tauri/llm.json`（密钥明文存本机），密钥字段可显示/隐藏。**识图提示词不展示**：保存时保留 `llm.json` 里已有的值，留空则用内置默认。**配置项只做持久化，不提供联网拉取模型列表**（`llm_fetch_models` 命令保留备用，UI 不调用）。
- 「识别结果」视图右上 **「AI 提问」**（或右键选中文字 →「用选中文字问 AI」）：把识别全文（或选中部分）作为 user 消息、配合已配置的系统提示词发出，回答显示在结果视图右栏下方（可「复制」）。旧的「提取文字」文字模式下右键选中文字 → AI 提问的入口仍在代码里保留。
- 框选后操作栏的 **「AI 识图」**：把选区图像（PNG，含标注）以 OpenAI 兼容的 `image_url` 内容块发给**视觉模型**识别，提示词按「调用方传入 → 配置的识图提示词 → 内置默认（先完整提取文字、再简要描述画面）」依次回退，回答同样显示在选区旁的面板。**模型需支持图像输入**（如 gpt-4o / qwen-vl / gemini 等），纯文本模型会返回接口错误。命令：`llm_chat_image`（Rust 侧把 base64 拼成 data URL，密钥仍不经页面网络）。
- **`Esc` 直接关闭整个框选覆盖窗**（文字模式与选择模式一致），不再“先关面板/先返回框选”。
- 网络请求在 **Rust 侧**（`src-tauri/src/commands/llm.rs`，`reqwest`）发起：规避浏览器 CORS、密钥不经页面网络层。命令：`get_llm_config` / `set_llm_config` / `llm_fetch_models` / `llm_chat`。接口按 OpenAI 兼容格式（`/models`、`/chat/completions`，非流式）。
- 已验证（真机 + 本地 OpenAI 兼容 mock 假服务）：保存配置回填、框选→提取文字→选中→「AI 提问」→面板在选区旁显示回答（含靠右选区自动翻到左侧），全链路通过；**「AI 识图」**也已在真机验证：框选→点 AI 识图→Rust 收到 `image_url` 内容块（base64 ≈110KB/750×500）→面板显示回答，mock 日志确认图片数据到达；`llm.json` 里已有的识图提示词仍会被使用（调用方 prompt 为空时），保存/回填/还原均正常。

## 主窗 = 一条窗口控制栏（无边框窗口）

- `tauri.conf.json`：`decorations: false`、`width 420` / `height 44`、`resizable: false`、`maximizable: false`、`center: true` —— 主窗本身就是一条控制栏。
- 栏内布局（`index.html` 的 `#titlebar`，样式与覆盖窗共用设计令牌）：左侧扫描框 logo +「eSearch」，右侧「截图」主按钮、设置齿轮（或 `Ctrl+,`）、分隔线、最小化、关闭。这条栏位于 `body` 层，**识别结果视图复用同一条**（功能与样式完全一致），设置视图隐藏它、用自己的标题头。
- 「截图」按钮直接调 `start_clip`；tooltip / `aria-label` 显示当前全局热键（`setHotkeyLabels()` 同步更新）。
- 设置齿轮 / `Ctrl+,` 让**同一主窗**展开为 520×620 的设置视图（`resize_main`），识别结果则是 1040×680 的结果视图；设置「完成 / ×」缩回原来的视图，结果视图按 `Esc` 缩回 420×44 控制栏并恢复原位置。
- 错误 / 提示信息：窗口只有 44px 高，没有空间放 toast，改为临时占用左侧品牌文字的位置（超长省略，`title` 里放全文，3.2s 后恢复「eSearch」）。
- 拖动：`#titlebar` 标 `data-tauri-drag-region="deep"`，空白处按住可拖动；按钮区不受影响。不再提供最大化与手动缩放（`resizable: false`），8 个 `.rz` 热区已移除。
- 关闭按钮 = 隐藏到托盘（Rust 侧拦截 `main` 的 `CloseRequested`）；设置/结果都在主窗内，抓屏时随主窗一起隐藏与恢复。
- ⚠️ 窗口 API 需要显式授权：`src-tauri/capabilities/default.json` 的 `windows` 含 `main` / `clip*`，权限保留 `allow-minimize` / `allow-start-dragging` / `allow-close` / `allow-show` / `allow-hide` / `allow-set-focus`；窗口尺寸切换走 Rust `resize_main`，前端不需要 `set-size` / `center` 等权限。
- 已验证（真机）：420×44 控制栏、截图按钮呼出覆盖窗、设置/结果视图展开与收回、最小化、关闭隐藏到托盘。

## 常驻托盘（状态栏）

- 启动即在任务栏通知区常驻一个托盘图标（提示：“eSearch · Tauri（点击左键框选）”）。
- **左键**托盘图标 → 直接进入框选截图；**右键** → 菜单：框选截图 / 显示主窗口 / 退出 eSearch。
- 关闭主窗口（点 X）不会退出进程，而是**隐藏到托盘继续常驻**；真正退出走托盘菜单的“退出”。

> 实现：`src-tauri/src/lib.rs` 里 `TrayIconBuilder` + `Menu` + `on_window_event`（拦截 `main` 的 `CloseRequested` 并 `prevent_close`）；托盘“框选”复用 `commands::open_clip`。需在 `Cargo.toml` 的 tauri 特性启用 `tray-icon`（和 `image-png`）。

## 全局快捷键（可自定义）

- 控制栏「截图」按钮的 tooltip 与「**设置 › 快捷键**」显示当前热键；点「修改…」后按下新组合键（需含 Ctrl / Alt / Shift 之一）即可更改，**立即生效并持久化**，重启后保留。
- 默认 `Ctrl+Alt+A`（Tauri accelerator 记为 `CommandOrControl+Alt+A`，跨平台）。按下即调用 `open_clip` 进入框选截图。
- 注册放在 **Rust 侧**（`src-tauri/src/commands/hotkey.rs`）：`tauri-plugin-global-shortcut` 的 `with_handler` 统一回调 → `open_clip`；`get_hotkey` / `set_hotkey` 两个命令给前端读写；配置存 `%APPDATA%/com.esearch.tauri/settings.json`。
- ⚠️ 插件的 `register` 会 `run_on_main_thread` 并阻塞等待主线程 —— **必须在 worker 线程调用**（`set_hotkey` 声明为 `async`；启动注册用 `async_runtime::spawn`），否则主线程自等死锁（同 `start_clip`）。新键被占用/无效时会自动回退旧键，保持可用。

## 快速开始

前置：**Rust（rustup，本机已装 1.100）**、Node 18+（本机 24）、Windows 需 WebView2（本机已装）。
Windows 上编译还需要 **VS Build Tools 的 C++ 工作负载**（本机已装 14.44）。

> ⚠️ Windows 用 MSVC 工具链时，`cargo` 需要 MSVC 的 `LIB/INCLUDE` 环境，且 Git Bash 自带的
> `/usr/bin/link.exe` 会遮蔽 MSVC 链接器。为避免踩坑，直接用本仓库脚本构建；或从
> “x64 Native Tools Command Prompt for VS 2022” 里运行 `npm run tauri dev`。

```powershell
cd esearch-tauri
npm install
npx tauri icon assets/icon.png          # 生成 ico/icns（已生成过可跳过）

# 方式一：纯 cargo 构建（自动加载 MSVC 环境，产物在 src-tauri/target/debug/）
scripts\build-win.bat build

# 方式二：跑开发版（vite + 应用窗口）
#   在 VS 开发者命令提示符中执行：
npm run tauri dev
```

## 已实测（本机 Windows 11）

| 项 | 结果 |
|----|------|
| `cargo build`（Rust 1.100 + MSVC 14.44） | ✅ 通过，产出 `esearch-tauri.exe`（约 13MB） |
| 应用启动 + 前端渲染 | ✅ 窗口正常；`app_info` IPC 仍可用（主窗 UI 已不再展示调试信息） |
| xcap 抓屏 | ✅ 真实抓到 2560×1600 @1.25x 全屏 |
| 前端 bundling（esearch-ocr + onnxruntime-web） | ✅ `vite build` 通过，产物含 wasm |
| **框选覆盖窗（自包含版真机）** | ✅ 全屏覆盖 + 拖拽框选（手柄）+ 工具面板 + `Enter` 复制并恢复主窗 |
| **离线 OCR 运行时（自包含版真机）** | ✅ 抓屏后 `OCR（示例）` 实际识别出 **1521 字**并复制到剪贴板（中英混排，esearch-ocr + onnxruntime-web wasm） |
| **自定义全局热键（自包含版真机）** | ✅ 控制栏 tooltip 与设置中显示当前热键，可录制/修改并持久化到 `settings.json`；默认 `Ctrl+Alt+A` 与自定义 `Ctrl+Shift+B` 按下均能呼出框选覆盖窗 |
| **提取文字（自包含版真机）** | ✅ 识别完成即退出全屏，主窗切到「识别结果」视图**左图右文**；图片上叠透明文字层可拖选并自动复制，右侧文字可右键问 AI；结果视图开着时再抓屏会隐藏并恢复 |
| **大模型 AI 提问 / AI 识图（真机 + mock）** | ✅ 设置中配置 API 地址/密钥/模型并自动持久化（不联网拉取）；结果视图「AI 提问」发识别全文、框选操作栏「AI 识图」发选区图像 → 结果视图 / 选区旁的面板显示回复（Rust `reqwest`，图像走 OpenAI `image_url` 内容块） |

## 现状与下一步

- [x] Tauri 2 工程骨架、IPC 通路（`app_info` 可跑，已实测）
- [x] 全局快捷键 / 剪贴板插件示例
- [x] 可行性分析与技术映射
- [x] 接入 `xcap` 完成抓屏（`capture_screens`，已实测）
- [x] 离线 OCR：复用 `esearch-ocr` + `onnxruntime-web`(wasm)，模型已下载到 `public/models/ppocr`
- [x] **框选编辑器**：全屏覆盖窗，拖拽新建 / 移动 / 八向缩放 / 标注工具；复制图片 / 提取文字（识别后退出全屏，主窗结果视图左图右文）/ 保存
- [x] **自动框选窗口**：鼠标悬停到哪个应用窗口就自动框住哪个（Win32 窗口枚举 + 命中测试），单击锁定、拖动自定义
- [x] **跨屏单窗口 + 应用内部区域 + UIA 元素级识别**：一个覆盖整个虚拟桌面的覆盖窗（DPI 混排可用），选区/复制/OCR 可跨屏；悬停可选中应用内部子窗口，再用 UIA 细化到元素级（只用于细化选区，不显示元素名/类型）；未选定区域前不显示工具条/操作栏
- [x] **常驻托盘**：左键框选 / 右键菜单（框选/显示主窗/退出）/ 关闭主窗隐藏到托盘不退进程
- [x] OCR 运行时在真机（自包含版 WebView2）实际识别验证通过（1521 字，中英混排）
- [x] **全局快捷键可自定义**：设置中录制/修改 + 持久化；Rust 侧注册，按下即框选（替代原“写剪贴板”演示）
- [x] **大模型 AI 提问**：设置 › AI 服务配置（API 地址/密钥/模型/系统提示词，自动保存）+ 结果视图「AI 提问」（或右键选中文字）发送识别内容，回答显示在结果视图
- [x] **AI 识图**：框选后操作栏「AI 识图」把选区图像发给视觉模型识别，回答显示在选区旁；识图提示词不再展示，沿用 `llm.json` 已有值或内置默认
- [x] **主窗自绘标题栏**：`decorations: false` + 前端控制栏（截图/设置/最小化/关闭到托盘），窗口即一条 420×44 控制栏；设置与识别结果在同一主窗内展开
- [x] **Apple HIG 全界面重构**：按 apple-design-skill 统一语义色/字体/间距/材质，主窗收敛为单一截屏任务 + 设置面板，删除脚手架与不必要配置；浅色/深色、窄视口、覆盖窗均已真机验证
- [x] **主题选择 / 控制栏主窗 / 文字选中即复制**：设置可选系统/浅色/深色并实时同步覆盖窗；主窗收敛为 420×44 控制栏（截图按钮在栏内）；提取文字后拖选即复制（2026-12-03 真机验证）
- [x] **设置 / 识别结果合并为主窗多视图**：主窗在 420×44 控制栏 / 520×620 设置 / 1040×680 识别结果之间切换，收回时恢复控制栏位置；不再有独立设置、结果窗口；UIA 只细化选区，界面上不显示元素名、控件类型、尺寸或窗口标题；工具条与操作栏均与选区水平居中（2026-12-03 真机验证）
- [x] **结果图片文字层 + 右键 AI**：结果视图图片上叠透明文字层，可拖选文字并自动复制；右侧文字可选中，右键「复制选中文字 / 用选中文字问 AI / 复制全部文字」（2026-12-03 真机验证）
- [x] **结果视图复用主控制栏**：控制栏与识别结果共用同一条 `#titlebar`（eSearch / 截图 / 设置 / 最小化 / 关闭到托盘），设置视图隐藏它；最小化后托盘「显示主窗口」与 `show_ocr_result` 走 Rust `unminimize()` 恢复（2026-12-03 真机验证）
- [ ] 截屏框选接入搜索/翻译落地页
- [ ] 贴图 / 滚动截屏 / 录屏 分阶段评估

## OCR 模型与 wasm（离线）

- 模型：`public/models/ppocr/{ppocr6_small_det.onnx, ppocr6_small_rec.onnx, dic.txt}`（来自 eSearch-OCR releases 4.0.0，约 30MB），由前端 `fetch` 读取。
- wasm：**不要覆盖 `ort.env.wasm.wasmPaths`**，让 onnxruntime-web 用自身打包的 `jsep` wasm（Vite/rollup 会产出 `assets/ort-wasm-simd-threaded.jsep-*.wasm` 并被正确解析）；若把 wasmPaths 指到 `public/ort`，Vite 开发态会以 `?import` 动态导入被转译而 500。`public/ort/` 里仍保留一份 jsep 副本兜底。
- `SharedArrayBuffer`：生产 WebView2 中可用（esearch-ocr 内部有 `instanceof SharedArrayBuffer` 检查）；而 Chrome 普通页面（非跨源隔离）里没有，故用浏览器预览调试会报 SAB 错，属预期。
- 前端入口：`src/ocr.ts`（懒加载 runner，`ocrImage(imgEl|canvas)` 返回识别文本，`ocrLines()` 返回逐行文本 + 包围盒）；框选覆盖窗的「提取文字」走同一管线。
- **模型预加载**：覆盖窗打开时即调用 `getRunner()`（`prewarmOcr`）把 det/rec/dic 与 wasm 一次性载入并常驻该 webview；真机验证：仅打开覆盖窗（未点 OCR）WebView2 进程工作集即 +≈435MB，状态条显示「后台加载 OCR 模型…→ OCR 已就绪」。

## 许可证提醒

eSearch 为 **GPL-3.0**。以其为基础重构并分发，衍生作品同样需以 GPL-3.0 开源。
