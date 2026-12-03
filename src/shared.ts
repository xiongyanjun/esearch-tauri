// 主窗控制栏与独立设置窗共用的小工具（主题 / 快捷键展示 / 配置类型）。

export type Theme = "system" | "light" | "dark";
export const THEME_KEY = "esearch.theme";

/** system / null → 按系统外观解析；light / dark 原样返回。 */
export function resolveTheme(t: string | null): "light" | "dark" {
  if (t === "light" || t === "dark") return t;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** 写到 <html data-theme>，并缓存到 localStorage（覆盖窗首帧共用）。 */
export function paintTheme(t: Theme) {
  document.documentElement.dataset.theme = resolveTheme(t);
  try {
    localStorage.setItem(THEME_KEY, t);
  } catch {
    /* 无存储权限时忽略 */
  }
}

export const MODIFIER_CODES = new Set([
  "ControlLeft", "ControlRight", "AltLeft", "AltRight",
  "ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight",
]);

/** 把 accelerator 字符串转成好看的展示：CommandOrControl+Alt+A → Ctrl + Alt + A */
export function accelToDisplay(accel: string): string {
  return accel
    .split("+")
    .map((t) => {
      const s = t.trim().toLowerCase();
      if (
        s === "commandorcontrol" ||
        s === "cmdorcontrol" ||
        s === "commandorctrl" ||
        s === "cmdorctrl" ||
        s === "control" ||
        s === "ctrl"
      )
        return "Ctrl";
      if (s === "alt" || s === "option") return "Alt";
      if (s === "shift") return "Shift";
      if (s === "super" || s === "command" || s === "cmd" || s === "meta") return "Win";
      return t.trim();
    })
    .join(" + ");
}

/** 把 KeyboardEvent.code 映射为 accelerator 的按键 token（不支持的返回 null）。 */
export function codeToToken(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return "Num" + code.slice(6);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  const map: Record<string, string> = {
    Space: "Space", Enter: "Enter", Tab: "Tab", Backquote: "`",
    Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
    Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/",
    ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
    Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
    Insert: "Insert", Delete: "Delete", Escape: "Escape",
  };
  return map[code] ?? null;
}

export type LlmConfig = {
  base_url: string;
  api_key: string;
  model: string;
  system_prompt: string;
  image_prompt: string;
};
