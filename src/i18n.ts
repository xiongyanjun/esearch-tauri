// 文案应用与语言切换。公共/i18n.js 在两个页面的 <head> 同步加载，
// 首帧前已按缓存选好语言；这里负责把 data-i18n* 属性应用到 DOM、
// 动态文案用 t() 取词，以及与 Rust 侧保存值 / 跨窗口广播同步。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type Lang = "zh" | "en";
export const LANG_KEY = "esearch.lang";
export const DEFAULT_LANG: Lang = "zh";

interface I18nBridge {
  t: (lang: string, key: string, vars?: Record<string, unknown>) => string;
}

declare global {
  interface Window {
    __ES_I18N__?: { t: I18nBridge["t"] };
  }
}

function bridge(): I18nBridge {
  const b = window.__ES_I18N__;
  if (!b) throw new Error("i18n bridge missing");
  return b;
}

/** 当前界面语言（<html lang> 在首帧前已按缓存设置）。 */
export function currentLang(): Lang {
  return document.documentElement.lang === "en" ? "en" : "zh";
}

/** 取一条文案；vars 里的 {name} 会被替换（如 {err}、{n}）。 */
export function t(key: string, vars?: Record<string, unknown>): string {
  return bridge().t(currentLang(), key, vars);
}

function applyNode(el: Element) {
  const text = el.getAttribute("data-i18n");
  if (text !== null) el.textContent = t(text);
  const title = el.getAttribute("data-i18n-title");
  if (title !== null) el.setAttribute("title", t(title));
  const aria = el.getAttribute("data-i18n-aria");
  if (aria !== null) el.setAttribute("aria-label", t(aria));
  const ph = el.getAttribute("data-i18n-placeholder");
  if (ph !== null) el.setAttribute("placeholder", t(ph));
}

/** 把页面里所有 data-i18n* 节点刷成当前语言（语言切换时重跑）。 */
export function applyI18n(root: ParentNode = document) {
  for (const el of root.querySelectorAll(
    "[data-i18n], [data-i18n-title], [data-i18n-aria], [data-i18n-placeholder]",
  )) {
    applyNode(el);
  }
}

/** 切换界面语言：写缓存、刷新 DOM、通知本窗口与其它窗口。 */
export function setLang(lang: Lang) {
  if (lang !== "zh" && lang !== "en") return;
  document.documentElement.lang = lang;
  document.documentElement.dataset.lang = lang;
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {
    /* 无存储权限时忽略 */
  }
  applyI18n();
  document.dispatchEvent(new CustomEvent("esearch-lang-changed", { detail: lang }));
}

/** 启动时与 Rust 保存值对齐；之后监听其它窗口 / Rust 的语言变更。 */
export function initLangSync() {
  invoke<Lang>("get_lang")
    .then((saved) => {
      if ((saved === "zh" || saved === "en") && saved !== currentLang()) setLang(saved);
    })
    .catch(() => {});
  listen<Lang>("lang-changed", (e) => setLang(e.payload)).catch(() => {});
}
