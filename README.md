# eSearch · Tauri 2 + Rust

用 **Tauri 2 + Rust** 重写的 [eSearch](https://github.com/xiongyanjun/eSearch)：Windows 优先的框选截图 / OCR / AI 工具。

> 当前为可运行版本：截图 → 标注 → 复制 / 保存 / 提取文字 / AI 识图；识别结果在主窗内以「左图右文」展示，图片上可直接拖选文字；支持 AI 提问、全局热键、托盘与浅色 / 深色主题。
>
> 本项目是 eSearch 的衍生作品，遵循 **GPL-3.0** 开源。

![控制栏](docs/ui-bar-light.png)

## 功能

- **框选截图**：全屏覆盖窗，自动贴合鼠标下的窗口并用 UI Automation 细化到元素级；一个覆盖窗横跨全部显示器，选区可跨屏；支持拖拽新建、移动、八向缩放。
- **标注**：矩形 / 箭头 / 画笔 / 文字 / 高亮，颜色与粗细可调，撤销 / 重做。
- **提取文字**：离线 OCR（`esearch-ocr` + `onnxruntime-web`，WebGPU 加速、失败回退 wasm）。识别后退出全屏，主窗展开为「识别结果」视图：左侧图片叠透明文字层（拖选即复制），右侧全文可选中、右键复制或用选中文字问 AI。
- **AI**：框选后「AI 识图」把选区图片发给视觉模型；识别结果视图「AI 提问」发送全文 / 选中文字。兼容 OpenAI 接口，请求由 Rust 侧发出，密钥不经过页面网络。
- **系统集成**：全局热键可录制修改、托盘常驻、关闭到托盘；主题支持跟随系统 / 浅色 / 深色。
- **单窗口**：控制栏（420×44）、设置（520×620）、识别结果（1040×680）在同一个主窗内切换，全屏覆盖窗仅在截图时出现。

## 截图

| 控制栏（浅色 / 深色） | 识别结果（左图右文） |
| --- | --- |
| ![控制栏浅色](docs/ui-bar-light.png) ![控制栏深色](docs/ui-bar-dark.png) | ![识别结果](docs/ui-result.png) |

![设置](docs/ui-settings-clean.png)

## 环境要求

- Windows 10 / 11（WebView2 运行时；Windows 11 已内置）
- Node.js 18+
- Rust stable（≥ 1.77）
- Visual Studio 2022 Build Tools（「使用 C++ 的桌面开发」+ Windows SDK）

OCR 模型已随仓库放在 `public/models/ppocr/`（约 30 MB），无需额外下载。

## 快速开始

```powershell
npm install
npm run tauri dev
```

构建自包含调试版（前端资源编译进 exe）：

```powershell
scripts\build-app.bat
```

产物：`src-tauri\target\debug\esearch-tauri.exe`。

构建 Release 安装包（NSIS）：

```powershell
scripts\build-release.bat --bundles nsis
```

产物：`src-tauri\target\release\esearch-tauri.exe` 与 `src-tauri\target\release\bundle\nsis\` 下的安装程序。

`scripts\build-win.bat` 用于在 MSVC 环境下直接执行 `cargo`（例如 `scripts\build-win.bat check`）。两个脚本都会通过 `vswhere` 自动定位 Visual Studio 并调用 `vcvars64.bat`，避免 Git Bash 自带的 `link.exe` 覆盖 MSVC 链接器。

## 项目结构

```
esearch-tauri/
├── index.html              主窗（控制栏 / 识别结果 / 设置三视图）
├── clip.html               框选覆盖窗
├── src/
│   ├── main.ts             主窗视图管理与全局交互
│   ├── clip.ts             框选、标注、复制 / 保存 / 提取 / AI 识图
│   ├── result-view.ts      识别结果视图（图片文字层 + 文字面板）
│   ├── settings-view.ts    设置视图（外观 / 快捷键 / AI 服务）
│   ├── ocr.ts              前端离线 OCR
│   ├── shared.ts           主题等共享工具
│   └── style.css
├── public/models/ppocr/    PaddleOCR det / rec 模型与字典
├── src-tauri/
│   ├── tauri.conf.json
│   ├── capabilities/default.json
│   └── src/
│       ├── main.rs
│       ├── lib.rs         插件、托盘、命令注册
│       └── commands/
│           ├── clip.rs          抓屏、覆盖窗、裁剪 / 剪贴板 / 保存、UIA
│           ├── main_window.rs   主窗视图尺寸与位置
│           ├── result_window.rs 识别结果数据
│           ├── hotkey.rs        全局快捷键
│           └── llm.rs           大模型配置与对话
├── scripts/                构建与图标脚本
└── docs/                   截图、可行性分析、开发日志
```

## 架构要点

- **主窗多视图**：Rust 命令 `resize_main(view)` 负责 `set_size` / `center` 并记住控制栏位置；前端用 `[hidden]` 切换视图。控制栏与识别结果共用同一个 `#titlebar`。
- **覆盖窗预建复用**：启动后在隐藏状态预建整屏覆盖窗，每次截图只换图 + `show`；关闭时先铺纯色遮罩再 `hide`，避免闪现上一张截图。
- **抓屏**：`xcap` 逐屏抓取后拼成虚拟桌面 RGBA，经 IPC 直接交给前端 `ImageBitmap`，不做 PNG 编解码。
- **OCR**：完全在前端 WebView 内运行，覆盖窗打开即后台预热模型。
- **配置**：`%APPDATA%\com.esearch.tauri\settings.json`（快捷键、主题）与 `llm.json`（API 地址 / 密钥 / 模型 / 提示词）。密钥以明文保存在本机文件中。

主要 IPC 命令：

| 命令 | 作用 |
| --- | --- |
| `start_clip` / `show_clip_window` / `close_clip_window` | 打开、显示、关闭框选覆盖窗 |
| `get_clip_image_rgba` / `get_clip_windows` / `uia_element_at` | 截图数据、窗口列表、元素级命中 |
| `clip_region_to_clipboard` / `copy_png_to_clipboard` / `save_png_default` | 复制选区、复制标注图、保存 PNG |
| `show_ocr_result` / `get_ocr_result` | 保存并读取识别结果 |
| `resize_main` | 切换主窗视图尺寸 |
| `get_hotkey` / `set_hotkey` | 读取 / 修改全局热键 |
| `get_theme` / `set_theme` | 读取 / 修改主题 |
| `get_llm_config` / `set_llm_config` / `llm_chat` / `llm_chat_image` | AI 配置与对话 |

## 文档

- [可行性分析](docs/feasibility.md)：Electron → Tauri 的技术映射与风险。
- [开发日志](docs/CHANGELOG.md)：按时间记录实现细节、真机验证与踩坑（含跨屏 DPI、UIA、闪烁优化等）。

## 已知限制 / 路线图

- 仅支持 Windows；macOS / Linux 未适配。
- 搜索 / 翻译落地页尚未接入。
- 录屏（WebCodecs）、贴图、滚动截屏尚未实现。
- OCR 在前端运行，首次加载模型需要数秒（已做后台预热）。

## 许可证

本项目以 **GPL-3.0** 发布，见 [LICENSE](LICENSE)。

eSearch 原项目：[xiongyanjun/eSearch](https://github.com/xiongyanjun/eSearch)（GPL-3.0）。OCR 使用 [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) 的 PP-OCR 模型，推理通过 [onnxruntime-web](https://github.com/microsoft/onnxruntime) 完成。
