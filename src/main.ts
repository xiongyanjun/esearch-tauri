// 主窗：一个窗口承载三种视图 —— 控制栏（420×44）/ 识别结果（1040×680）/ 设置（520×620）。
// 控制栏在「控制栏」与「识别结果」两个视图里共用（同一份 DOM，功能与样式完全一致）；
// 视图切换由 Rust 命令 `resize_main` 调整窗口尺寸与位置；全屏框选覆盖窗仍是独立窗口，仅截图时出现。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { accelToDisplay, paintTheme, THEME_KEY, type Theme } from "./shared";
import { applyI18n, currentLang, initLangSync, t } from "./i18n";
import { initResultView } from "./result-view";
import { initSettingsView } from "./settings-view";
// 与窗口 / 托盘共用同一张源图标（src-tauri/icons），避免控制栏再手绘一个。
import appIconUrl from "../src-tauri/icons/128x128@2x.png";

const appWindow = getCurrentWindow();

(document.getElementById("app-mark") as HTMLImageElement).src = appIconUrl;
applyI18n();
initLangSync();

// ---------- 视图管理 ----------
type View = "bar" | "result" | "settings";
let currentView: View = "bar";
let settingsReturnView: View = "bar";

const titlebar = document.getElementById("titlebar") as HTMLElement;
const resultEl = document.getElementById("view-result") as HTMLElement;
const settingsEl = document.getElementById("view-settings") as HTMLElement;

async function switchView(view: View) {
  if (view === currentView) return;
  // 离开设置前先把 500ms 防抖里的 AI 配置写完
  if (currentView === "settings") await settingsView.beforeLeave();
  resultEl.hidden = view !== "result";
  settingsEl.hidden = view !== "settings";
  // 设置视图用自己的标题头；控制栏与识别结果共用顶部控制栏。
  titlebar.hidden = view === "settings";
  currentView = view;
  try {
    await invoke("resize_main", { view });
  } catch (e) {
    toast(t("viewSwitchFailed", { err: e }), "error");
  }
  if (view === "result") resultView.onShow();
  if (view === "settings") settingsView.onShow();
}

const resultView = initResultView();
const settingsView = initSettingsView({
  onClose: () => void switchView(settingsReturnView),
});

function openSettings() {
  if (currentView === "settings") return;
  settingsReturnView = currentView;
  void switchView("settings");
}

// 识别完成：Rust 已把主窗切到结果尺寸并显示，这里切 DOM 视图并取数据。
listen("ocr-result", () => {
  void (async () => {
    await switchView("result");
    await resultView.reload();
    resultView.onShow();
  })();
}).catch(() => {});

// ---------- 窗口按钮（控制栏内） ----------
document.getElementById("win-min")!.addEventListener("click", () => {
  appWindow.minimize().catch(() => {});
});
document.getElementById("win-close")!.addEventListener("click", () => {
  // 主窗关闭 = 隐藏到托盘（Rust 侧拦截 CloseRequested）
  appWindow.close().catch(() => {});
});

// ---------- 状态提示 ----------
// 控制栏只有 44px 高，没有空间放 toast：提示临时占用品牌文字的位置，完整内容放在 title 里。
const brandLabel = document.getElementById("tb-name") as HTMLSpanElement;
let brandTimer = 0;

function toast(msg: string, kind: "" | "error" = "") {
  brandLabel.textContent = msg;
  brandLabel.title = msg;
  brandLabel.classList.add("showing");
  brandLabel.classList.toggle("error", kind === "error");
  window.clearTimeout(brandTimer);
  brandTimer = window.setTimeout(() => {
    brandLabel.textContent = "eSearch";
    brandLabel.title = "";
    brandLabel.classList.remove("showing", "error");
  }, 3200);
}

// ---------- 外观主题 ----------
let themeChoice: Theme = "system";

function markTheme(t: Theme) {
  themeChoice = t;
  paintTheme(t);
}

(() => {
  let cached: string | null = null;
  try {
    cached = localStorage.getItem(THEME_KEY);
  } catch {
    /* ignore */
  }
  if (cached === "system" || cached === "light" || cached === "dark") markTheme(cached);
  invoke<Theme>("get_theme")
    .then((t) => markTheme(t))
    .catch(() => {});
})();

window
  .matchMedia("(prefers-color-scheme: light)")
  .addEventListener("change", () => {
    if (themeChoice === "system") markTheme("system");
  });

listen<Theme>("theme-changed", (e) => markTheme(e.payload)).catch(() => {});

// ---------- 框选截图 ----------
const btnClip = document.getElementById("btn-clip") as HTMLButtonElement;

btnClip.addEventListener("click", async () => {
  btnClip.disabled = true;
  try {
    await invoke("start_clip");
  } catch (e) {
    toast(t("captureFailed", { err: e }), "error");
  } finally {
    btnClip.disabled = false;
  }
});

// 按钮 tooltip 显示当前全局热键（在设置里修改后由 Rust 广播 hotkey-changed）
function setHotkeyLabel(accel: string) {
  const text = accelToDisplay(accel || t("hotkeyNotSet"));
  btnClip.title = t("captureTooltip", { accel: text });
  btnClip.setAttribute("aria-label", t("captureTooltip", { accel: text }));
}

invoke<string>("get_hotkey")
  .then(setHotkeyLabel)
  .catch(() => {});
listen<string>("hotkey-changed", (e) => setHotkeyLabel(e.payload)).catch(() => {});

// ---------- 设置 / 键盘 ----------
document.getElementById("open-settings")!.addEventListener("click", openSettings);

window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === ",") {
    e.preventDefault();
    openSettings();
    return;
  }
  if (e.key === "Escape" && currentView === "result") {
    e.preventDefault();
    void switchView("bar");
  }
});
