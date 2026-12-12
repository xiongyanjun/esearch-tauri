// 设置视图：外观 / 快捷键 / AI 服务。直接嵌在主窗里（index.html 的 #view-settings），
// 不再单独开窗口；打开时主窗由 Rust 调成 520×620，关闭后回到原来的视图尺寸。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  accelToDisplay,
  codeToToken,
  MODIFIER_CODES,
  paintTheme,
  THEME_KEY,
  type LlmConfig,
  type Theme,
} from "./shared";
import { applyI18n, initLangSync, type Lang, t } from "./i18n";

export type SettingsView = {
  /** 离开设置视图前调用：把 500ms 防抖里还没保存的 AI 配置立即写入。 */
  beforeLeave: () => Promise<void>;
  /** 设置视图变为可见时调用（刷新快捷键等）。 */
  onShow: () => void;
};

export function initSettingsView(opts: { onClose: () => void }): SettingsView {
  const root = document.getElementById("view-settings")!;
  const isActive = () => !root.hidden;

  // ---------- 状态提示（底部） ----------
  const statusEl = document.getElementById("settings-status")!;
  let statusTimer = 0;

  function setStatus(msg: string, kind: "" | "ok" | "err" = "") {
    statusEl.textContent = msg;
    statusEl.className = kind ? `status ${kind}` : "status";
    window.clearTimeout(statusTimer);
    if (kind === "ok") {
      statusTimer = window.setTimeout(() => {
        statusEl.textContent = "";
        statusEl.className = "status";
      }, 2200);
    }
  }

  // ---------- 外观主题 ----------
  const themeBtns = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[data-theme-choice]"),
  );
  let themeChoice: Theme = "system";

  function markTheme(t: Theme) {
    themeChoice = t;
    paintTheme(t);
    for (const b of themeBtns) {
      b.setAttribute("aria-checked", String(b.dataset.themeChoice === t));
    }
  }

  async function chooseTheme(theme: Theme) {
    markTheme(theme);
    try {
      await invoke<string>("set_theme", { theme });
    } catch (e) {
      setStatus(t("themeSaveFailed", { err: e }), "err");
    }
  }

  for (const b of themeBtns) {
    b.addEventListener("click", () => void chooseTheme(b.dataset.themeChoice as Theme));
  }

  // ---------- 界面语言 ----------
  const langBtns = Array.from(
    document.querySelectorAll<HTMLButtonElement>("[data-lang-choice]"),
  );
  let langChoice: Lang = "zh";

  function markLang(l: Lang) {
    langChoice = l;
    document.documentElement.lang = l;
    document.documentElement.dataset.lang = l;
    try {
      localStorage.setItem("esearch.lang", l);
    } catch {
      /* ignore */
    }
    applyI18n();
    for (const b of langBtns) {
      b.setAttribute("aria-checked", String(b.dataset.langChoice === l));
    }
  }

  for (const b of langBtns) {
    b.addEventListener("click", () => {
      const choice = b.dataset.langChoice as string;
      // 「跟随系统」：跟随系统语言；界面只显示当前解析出的 zh / en。
      const l = choice === "auto" ? (sysLang() === "en" ? "en" : "zh") : (choice as Lang);
      if (l === langChoice) return;
      markLang(l);
      if (choice === "auto") {
        // 跟随系统不写死语言；只刷新展示，Rust 侧仍按系统语言解析。
        return;
      }
      void invoke<string>("set_lang", { lang: l }).catch((e) => {
        setStatus(t("langSaveFailed", { err: e }), "err");
        markLang(currentSavedLang());
      });
    });
  }

  function sysLang(): "zh" | "en" {
    return window.matchMedia("(prefers-language: en)").matches ? "en" : "zh";
  }

  function currentSavedLang(): Lang {
    const saved = document.documentElement.dataset.lang;
    return saved === "en" ? "en" : "zh";
  }

  // 启动：内联脚本已按缓存选好语言，这里与 Rust 侧保存值对齐
  invoke<Lang>("get_lang")
    .then((saved) => {
      if ((saved === "zh" || saved === "en") && saved !== currentSavedLang()) {
        markLang(saved);
      }
    })
    .catch(() => {});
  listen<Lang>("lang-changed", (e) => markLang(e.payload)).catch(() => {});
  initLangSync();

  // 启动：内联脚本已按缓存上色，这里再与 Rust 侧保存值对齐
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

  // 其它视图/覆盖窗改了主题也同步
  listen<Theme>("theme-changed", (e) => markTheme(e.payload)).catch(() => {});

  // ---------- 开机自启 ----------
  const autostartToggle = document.getElementById("autostart-toggle") as HTMLButtonElement;
  let autostartBusy = false;

  async function refreshAutostart() {
    try {
      const enabled = await invoke<boolean>("get_autostart");
      autostartToggle.setAttribute("aria-checked", String(enabled));
    } catch (e) {
      setStatus(t("autostartReadFailed", { err: e }), "err");
    }
  }

  autostartToggle.addEventListener("click", async () => {
    if (autostartBusy) return;
    const next = autostartToggle.getAttribute("aria-checked") !== "true";
    autostartBusy = true;
    autostartToggle.disabled = true;
    try {
      const enabled = await invoke<boolean>("set_autostart", { enabled: next });
      autostartToggle.setAttribute("aria-checked", String(enabled));
      setStatus(enabled ? t("autostartOn") : t("autostartOff"), "ok");
    } catch (e) {
      setStatus(t("autostartSetFailed", { err: e }), "err");
      await refreshAutostart();
    } finally {
      autostartBusy = false;
      autostartToggle.disabled = false;
    }
  });

  void refreshAutostart();

  // ---------- 全局快捷键 ----------
  const hkDisplay = document.getElementById("hotkey-display") as HTMLElement;
  const hkRecordBtn = document.getElementById("btn-hotkey-record") as HTMLButtonElement;
  const hkHint = document.getElementById("hotkey-hint")!;

  function setHotkeyLabels(accel: string) {
    hkDisplay.textContent = accelToDisplay(accel || "（未设置）");
  }

  let recording = false;

  async function refreshHotkeyDisplay() {
    try {
      const hk = await invoke<string>("get_hotkey");
      setHotkeyLabels(hk);
    } catch (e) {
      hkDisplay.textContent = t("hotkeyReadFailed", { err: e });
    }
  }

  function startRecording() {
    if (recording) return;
    recording = true;
    hkRecordBtn.textContent = t("recording");
    hkDisplay.textContent = t("pressCombo");
    hkDisplay.classList.add("recording");
    hkHint.textContent = t("pressHint");
  }

  function stopRecording() {
    recording = false;
    hkRecordBtn.textContent = t("edit");
    hkDisplay.classList.remove("recording");
  }

  hkRecordBtn.addEventListener("click", startRecording);

  window.addEventListener("keydown", async (e) => {
    if (!isActive() || !recording) return;
    e.preventDefault();
    // 录制时 Esc 只取消录制，不能继续冒泡到「关闭设置」的监听器。
    e.stopImmediatePropagation();

    if (e.key === "Escape") {
      stopRecording();
      await refreshHotkeyDisplay();
      hkHint.textContent = t("cancelHint");
      return;
    }
    if (MODIFIER_CODES.has(e.code)) return; // 只按了修饰键，继续等主键

    const token = codeToToken(e.code);
    if (!token) return;

    const mods: string[] = [];
    if (e.ctrlKey || e.metaKey) mods.push("CommandOrControl");
    if (e.altKey) mods.push("Alt");
    if (e.shiftKey) mods.push("Shift");
    if (mods.length === 0) {
      hkHint.textContent = t("needsModifier");
      return;
    }

    const accel = [...mods, token].join("+");
    stopRecording();
    hkDisplay.textContent = t("saving");
    try {
      const saved = await invoke<string>("set_hotkey", { accel });
      setHotkeyLabels(saved);
      hkHint.textContent = t("savedHotkey");
    } catch (err) {
      hkHint.textContent = t("saveHotkeyFailed", { err });
      await refreshHotkeyDisplay();
    }
  });

  // ---------- AI 服务配置（改动自动保存） ----------
  const llmBase = document.getElementById("llm-base") as HTMLInputElement;
  const llmKey = document.getElementById("llm-key") as HTMLInputElement;
  const llmModel = document.getElementById("llm-model") as HTMLInputElement;
  const llmTranslateModel = document.getElementById("llm-translate-model") as HTMLInputElement;
  const llmTranslateReasoning = document.getElementById(
    "llm-translate-reasoning",
  ) as HTMLSelectElement;
  const llmSystem = document.getElementById("llm-system") as HTMLTextAreaElement;
  const llmKeyToggle = document.getElementById("llm-key-toggle") as HTMLButtonElement;

  let llmLoaded: LlmConfig = {
    base_url: "",
    api_key: "",
    model: "",
    system_prompt: "",
    image_prompt: "",
    translate_model: "",
    translate_reasoning: "",
  };
  let llmDirty = false;
  let llmSaveTimer = 0;

  (async () => {
    try {
      llmLoaded = await invoke<LlmConfig>("get_llm_config");
      llmBase.value = llmLoaded.base_url || "";
      llmKey.value = llmLoaded.api_key || "";
      llmModel.value = llmLoaded.model || "";
      llmTranslateModel.value = llmLoaded.translate_model || "";
      llmTranslateReasoning.value = llmLoaded.translate_reasoning || "";
      llmSystem.value = llmLoaded.system_prompt || "";
    } catch (e) {
      setStatus(t("llmReadFailed", { err: e }), "err");
    }
  })();

  async function flushLlm(): Promise<boolean> {
    if (!llmDirty) return true;
    // 只改界面上这几项，保留配置里未展示的字段（如识图提示词）
    let base = llmLoaded;
    try {
      base = await invoke<LlmConfig>("get_llm_config");
    } catch {
      /* 读取失败时沿用启动时载入的配置 */
    }
    const cfg: LlmConfig = {
      ...base,
      base_url: llmBase.value.trim(),
      api_key: llmKey.value.trim(),
      model: llmModel.value.trim(),
      translate_model: llmTranslateModel.value.trim(),
      translate_reasoning: llmTranslateReasoning.value,
      system_prompt: llmSystem.value,
    };
    try {
      await invoke("set_llm_config", { config: cfg });
      llmLoaded = cfg;
      llmDirty = false;
      setStatus(t("savedShort"), "ok");
      return true;
    } catch (e) {
      setStatus(t("saveFailed", { err: e }), "err");
      return false;
    }
  }

  function scheduleLlmSave() {
    llmDirty = true;
    window.clearTimeout(llmSaveTimer);
    llmSaveTimer = window.setTimeout(() => void flushLlm(), 500);
  }

  for (const el of [llmBase, llmKey, llmModel, llmTranslateModel, llmSystem]) {
    el.addEventListener("input", scheduleLlmSave);
  }
  llmTranslateReasoning.addEventListener("change", scheduleLlmSave);

  llmKeyToggle.addEventListener("click", () => {
    const show = llmKey.type === "password";
    llmKey.type = show ? "text" : "password";
    llmKeyToggle.textContent = show ? t("hideKey") : t("showKey");
    llmKeyToggle.setAttribute("aria-label", show ? t("hideKeyAria") : t("showKeyAria"));
    llmKey.focus();
  });

  // ---------- 关闭设置视图 ----------
  async function closeView() {
    if (recording) stopRecording();
    window.clearTimeout(llmSaveTimer);
    const ok = await flushLlm();
    if (!ok) return; // 保存失败就留在设置里，避免改动丢失
    opts.onClose();
  }

  document.getElementById("settings-close")!.addEventListener("click", () => void closeView());
  document.getElementById("settings-done")!.addEventListener("click", () => void closeView());

  window.addEventListener("keydown", (e) => {
    if (!isActive() || recording) return;
    if (e.key === "Escape") {
      e.preventDefault();
      void closeView();
    }
  });

  return {
    beforeLeave: async () => {
      window.clearTimeout(llmSaveTimer);
      await flushLlm();
    },
    onShow: () => {
      void refreshHotkeyDisplay();
      void refreshAutostart();
    },
  };
}
