// 框选编辑器（clip 覆盖窗）：选择/移动/八向缩放 + 标注工具（矩形/箭头/画笔/文字/高亮）
// + 颜色/粗细 + 撤销重做；复制图片 / 提取文字（交主窗结果视图）/ AI 识图 / 保存。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { getRunner, ocrLines, setOcrProgress } from "./ocr";
import { resolveTheme, THEME_KEY } from "./shared";
import { applyI18n, initLangSync, t } from "./i18n";

applyI18n();
initLangSync();

type Rect = { x: number; y: number; w: number; h: number };
type Pt = { x: number; y: number };
type Tool = "select" | "rect" | "arrow" | "pen" | "text" | "highlight";

type Ann =
  | { kind: "rect"; rect: Rect; color: string; w: number }
  | { kind: "highlight"; rect: Rect; color: string; w: number }
  | { kind: "arrow"; x1: number; y1: number; x2: number; y2: number; color: string; w: number }
  | { kind: "pen"; pts: Pt[]; color: string; w: number }
  | { kind: "text"; x: number; y: number; text: string; color: string; size: number };

const canvas = document.getElementById("c") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const bar = document.getElementById("bar") as HTMLDivElement;
const statusEl = document.getElementById("status") as HTMLDivElement;
const tools = document.getElementById("tools") as HTMLDivElement;
const textInput = document.getElementById("textInput") as HTMLInputElement;
const widthRange = document.getElementById("widthRange") as HTMLInputElement;
const aiPanel = document.getElementById("aiPanel") as HTMLDivElement;
const aiBody = document.getElementById("aiBody") as HTMLDivElement;
const aiCopy = document.getElementById("aiCopy") as HTMLButtonElement;
const aiClose = document.getElementById("aiClose") as HTMLButtonElement;
const aiComposer = document.getElementById("aiComposer") as HTMLFormElement;
const aiInput = document.getElementById("aiInput") as HTMLTextAreaElement;
const aiSend = document.getElementById("aiSend") as HTMLButtonElement;
const veil = document.getElementById("veil") as HTMLDivElement;
const transLayer = document.getElementById("transLayer") as HTMLDivElement;
const transBody = document.getElementById("transBody") as HTMLDivElement;
const transCopy = document.getElementById("transCopy") as HTMLButtonElement;
const transClose = document.getElementById("transClose") as HTMLButtonElement;
const transLoading = document.getElementById("transLoading") as HTMLDivElement;
const transLoadingText = document.getElementById("transLoadingText") as HTMLSpanElement;
const transDirBtn = document.getElementById("transDirBtn") as HTMLButtonElement;
const transDirLangs = Array.from(
  transDirBtn.querySelectorAll<HTMLElement>("[data-dir-role]"),
);
const transToggleBtn = document.getElementById("transToggleBtn") as HTMLButtonElement;
const transToggleLabel = document.getElementById("transToggleLabel") as HTMLSpanElement;

// ---------- 翻译方向（中→英 / 英→中，默认中→英；本机记忆） ----------
type TransDir = "zh2en" | "en2zh";
const TRANS_DIR_KEY = "esearch.transDir";

function readTransDir(): TransDir {
  try {
    return localStorage.getItem(TRANS_DIR_KEY) === "zh2en" ? "zh2en" : "en2zh";
  } catch {
    return "en2zh";
  }
}

let transDir: TransDir = readTransDir();
/** 译文层当前是否切到「原文」视图（仅隐藏译文，保留命中区与切换按钮）。 */
let showingOriginal = false;
let translatedText = "";
/** 当前译文行（物理像素坐标，相对选区），复制/保存图片时同步合成进去。 */
let transItems: { text: string; box: { x: number; y: number; w: number; h: number } }[] = [];

function markTransDir() {
  const zh2en = transDir === "zh2en";
  // 单个方向按钮：箭头默认朝左（英→中），切到中→英时旋转 180° 朝右。
  transDirBtn.classList.toggle("zh2en", zh2en);
  transDirBtn.title = t(zh2en ? "transZhEn" : "transEnZh");
  transDirBtn.setAttribute(
    "aria-label",
    `${t("transDir")}: ${t(zh2en ? "transZhEn" : "transEnZh")}`,
  );
  // 高亮源语言：中→英时高亮「中」，英→中时高亮「英」。
  for (const el of transDirLangs) {
    const isSource = (el.dataset.dirRole === "zh") === zh2en;
    el.classList.toggle("src", isSource);
  }
}
markTransDir();
listen("lang-changed", () => {
  markTransDir();
  markTransToggle();
}).catch(() => {});

// ---------- 外观主题（与主窗共用 localStorage 键；主窗保存后由 Rust 广播 theme-changed） ----------
/** 画布上的选区描边/手柄颜色从 CSS 令牌取，跟随浅色 / 深色主题。 */
let accentColor = "#0a84ff";

function applyTheme(choice: string | null) {
  document.documentElement.dataset.theme = resolveTheme(choice);
  accentColor =
    getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() ||
    "#0a84ff";
}

applyTheme(localStorage.getItem(THEME_KEY));

listen<string>("theme-changed", (e) => {
  try {
    localStorage.setItem(THEME_KEY, e.payload);
  } catch {
    /* ignore */
  }
  applyTheme(e.payload);
  if (bg) render();
}).catch(() => {});

const HANDLE = 8;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

let bg: HTMLImageElement | ImageBitmap;
// 底图的自然宽度（Image 用 naturalWidth，ImageBitmap 用 width）
const bgW = () => (bg instanceof HTMLImageElement ? bg.naturalWidth : bg.width);
let canvasW = 0;
let canvasH = 0;
let scale = 1;
let dpr = 1;
let rect: Rect = { x: 0, y: 0, w: 0, h: 0 };
let mode: "new" | "move" | "resize" | "draw" | "auto" | null = null;
let activeHandle = "";
let startX = 0;
let startY = 0;
let startRect: Rect = { x: 0, y: 0, w: 0, h: 0 };

// ---------- 自动框选窗口 ----------
type WinBox = {
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  /** 顶层窗口句柄：用于 UIA 元素级命中（子窗口为 0）。 */
  hwnd: number;
  /** 应用内部的子窗口（面板/内容区），已按“由深到浅”排序。 */
  children?: WinBox[];
};
/** 抓屏时采集到的可见窗口（CSS 坐标，z 序从上到下）。 */
let winBoxes: WinBox[] = [];
/** 虚拟桌面左上角（绝对物理像素）：把窗口/光标/UIA 的绝对坐标换到覆盖窗内。 */
let originX = 0;
let originY = 0;
/** 各显示器矩形（CSS 坐标）：工具条/操作栏尽量不跨到另一块屏。 */
let monitors: Rect[] = [];
/** 打开覆盖窗后默认进入“鼠标移到哪个窗口就框选哪个窗口”；单击锁定、拖动转为手动画框。 */
let autoMode = true;
/** 当前悬停窗口的标识，避免鼠标每动一下都重绘。 */
let hoverKey = "";
/** 最近一次 UIA 元素级命中（CSS 坐标）及其所属顶层窗口，光标仍在其中时保持不动。 */
let lastUia: Rect | null = null;
let lastUiaTop = 0;
/** UIA 查询的防抖/代际：鼠标每动一次就作废上一次结果。 */
let uiaGen = 0;
let uiaTimer = 0;

let tool: Tool = "select";
let color = "#ff3b30";
let lineWidth = 3;
let annotations: Ann[] = [];
let redoStack: Ann[] = [];
let drawing: Ann | null = null;
let busy = false;
// AI 面板当前展示的最新回答（用于「复制」）。
let aiAnswer = "";
/** AI 对话历史（OpenAI 兼容消息）；首条含选区截图，后续追问原样带上。 */
type AiContent = string | Array<Record<string, unknown>>;
type AiMessage = { role: "user" | "assistant"; content: AiContent };
let aiMessages: AiMessage[] = [];
let aiBusy = false;
/** 对话代次：重新识图 / 重置框选后，旧请求的回包直接丢弃。 */
let aiGen = 0;

type StatusKind = "info" | "ok" | "err";

/** 底部状态提示：info 中性、ok 成功、err 失败；颜色跟随主题令牌，不再统一用黄色。 */
function status(msg: string, ms = 2000, kind: StatusKind = "info") {
  statusEl.textContent = msg;
  statusEl.dataset.kind = kind;
  statusEl.style.display = "block";
  if (ms > 0) setTimeout(() => (statusEl.style.display = "none"), ms);
}

function handlePoints(r: Rect) {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return [
    { id: "nw", x: r.x, y: r.y },
    { id: "n", x: cx, y: r.y },
    { id: "ne", x: r.x + r.w, y: r.y },
    { id: "e", x: r.x + r.w, y: cy },
    { id: "se", x: r.x + r.w, y: r.y + r.h },
    { id: "s", x: cx, y: r.y + r.h },
    { id: "sw", x: r.x, y: r.y + r.h },
    { id: "w", x: r.x, y: cy },
  ];
}

// ---------- 绘制 ----------
type MapFn = (p: Pt) => [number, number];

function drawAnn(g: CanvasRenderingContext2D, a: Ann, map: MapFn, s: number) {
  g.save();
  g.lineJoin = "round";
  g.lineCap = "round";
  if (a.kind === "rect") {
    const [x1, y1] = map({ x: a.rect.x, y: a.rect.y });
    const [x2, y2] = map({ x: a.rect.x + a.rect.w, y: a.rect.y + a.rect.h });
    g.strokeStyle = a.color;
    g.lineWidth = a.w * s;
    g.strokeRect(x1, y1, x2 - x1, y2 - y1);
  } else if (a.kind === "highlight") {
    const [x1, y1] = map({ x: a.rect.x, y: a.rect.y });
    const [x2, y2] = map({ x: a.rect.x + a.rect.w, y: a.rect.y + a.rect.h });
    g.globalAlpha = 0.35;
    g.fillStyle = a.color;
    g.fillRect(x1, y1, x2 - x1, y2 - y1);
  } else if (a.kind === "arrow") {
    const [x1, y1] = map({ x: a.x1, y: a.y1 });
    const [x2, y2] = map({ x: a.x2, y: a.y2 });
    g.strokeStyle = a.color;
    g.fillStyle = a.color;
    g.lineWidth = a.w * s;
    g.beginPath();
    g.moveTo(x1, y1);
    g.lineTo(x2, y2);
    g.stroke();
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const head = Math.max(10, a.w * s * 4);
    g.beginPath();
    g.moveTo(x2, y2);
    g.lineTo(x2 - head * Math.cos(ang - 0.45), y2 - head * Math.sin(ang - 0.45));
    g.lineTo(x2 - head * Math.cos(ang + 0.45), y2 - head * Math.sin(ang + 0.45));
    g.closePath();
    g.fill();
  } else if (a.kind === "pen") {
    if (a.pts.length < 2) {
      if (a.pts.length === 1) {
        const [px, py] = map(a.pts[0]);
        g.fillStyle = a.color;
        g.beginPath();
        g.arc(px, py, (a.w * s) / 2, 0, Math.PI * 2);
        g.fill();
      }
    } else {
      g.strokeStyle = a.color;
      g.lineWidth = a.w * s;
      g.beginPath();
      const [sx, sy] = map(a.pts[0]);
      g.moveTo(sx, sy);
      for (let i = 1; i < a.pts.length; i++) {
        const [px, py] = map(a.pts[i]);
        g.lineTo(px, py);
      }
      g.stroke();
    }
  } else if (a.kind === "text") {
    const [x, y] = map({ x: a.x, y: a.y });
    g.fillStyle = a.color;
    g.font = `600 ${a.size * s}px system-ui, sans-serif`;
    g.textBaseline = "top";
    g.fillText(a.text, x, y + 2);
  }
  g.restore();
}

function render() {
  // 按 devicePixelRatio 把绘制坐标系映射到物理像素缓冲区，保证截图 1:1 不失真
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, canvasW, canvasH);
  ctx.drawImage(bg, 0, 0, canvasW, canvasH);

  const hasSel = rect.w >= 1 && rect.h >= 1;
  if (hasSel) {
    // 选区外变暗
    ctx.save();
    ctx.fillStyle = "rgba(0,0,0,0.5)";
    ctx.beginPath();
    ctx.rect(0, 0, canvasW, canvasH);
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.fill("evenodd");
    ctx.restore();

    // 标注（裁剪在选区内）
    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();
    const identity: MapFn = (p) => [p.x, p.y];
    for (const a of annotations) drawAnn(ctx, a, identity, 1);
    if (drawing) drawAnn(ctx, drawing, identity, 1);
    ctx.restore();

    // 边框：细描边（颜色跟随主题的系统强调色）
    ctx.strokeStyle = accentColor;
    ctx.lineWidth = 1;
    ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.w, rect.h);

    // 手柄（仅选择工具）：圆形，易抓取
    if (tool === "select") {
      for (const h of handlePoints(rect)) {
        ctx.beginPath();
        ctx.arc(h.x, h.y, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = "#fff";
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = accentColor;
        ctx.stroke();
      }
    }

    // 选区上不画尺寸/窗口标题等任何标注：只保留选框本身。
  }

  // 只在“已经选定区域”之后才展示工具栏：自动框选悬停、手动画框过程中都只画选框，不出工具
  tools.style.display = hasSel && !autoMode && mode !== "new" ? "flex" : "none";
  positionTools();
  positionBar();
}

/** 选区所在（重叠面积最大）的显示器；拿不到显示器信息时返回 null。 */
function monitorOf(r: Rect): Rect | null {
  let best: Rect | null = null;
  let bestArea = 0;
  for (const m of monitors) {
    const iw = Math.min(r.x + r.w, m.x + m.w) - Math.max(r.x, m.x);
    const ih = Math.min(r.y + r.h, m.y + m.h) - Math.max(r.y, m.y);
    const area = Math.max(0, iw) * Math.max(0, ih);
    if (area > bestArea) {
      bestArea = area;
      best = m;
    }
  }
  if (best) return best;
  return (
    monitors.find(
      (m) => r.x >= m.x && r.x <= m.x + m.w && r.y >= m.y && r.y <= m.y + m.h,
    ) ?? null
  );
}

/** 浮动面板的可用范围：限制在选区所在的那块屏内，避免跨到另一块显示器。 */
function boundsFor(r: Rect) {
  const m = monitorOf(r);
  return m
    ? { x0: m.x, y0: m.y, x1: m.x + m.w, y1: m.y + m.h }
    : { x0: 0, y0: 0, x1: canvasW, y1: canvasH };
}

const clampX = (b: { x0: number; x1: number }, x: number, w: number) =>
  clamp(x, b.x0 + 8, Math.max(b.x0 + 8, b.x1 - w - 8));
const clampY = (b: { y0: number; y1: number }, y: number, h: number) =>
  clamp(y, b.y0 + 8, Math.max(b.y0 + 8, b.y1 - h - 8));

/** 工具条贴着选区：优先在选区上方居中，放不下则翻到下方；始终限制在选区所在屏内。 */
function positionTools() {
  if (tools.style.display === "none") return;
  const tw = tools.offsetWidth;
  const th = tools.offsetHeight;
  const b = boundsFor(rect);
  const tx = clampX(b, rect.x + (rect.w - tw) / 2, tw);
  let ty = rect.y - th - 10;
  let above = true;
  if (ty < b.y0 + 8) {
    ty = rect.y + rect.h + 10;
    above = false;
  }
  tools.style.left = `${tx}px`;
  tools.style.top = `${clampY(b, ty, th)}px`;
  tools.dataset.above = above ? "1" : "0";
}

function positionBar() {
  // 同样只在选定区域（非自动悬停）后出现
  const done = mode === null && !autoMode && rect.w >= 2 && rect.h >= 2;
  if (!done) {
    bar.style.display = "none";
    return;
  }
  bar.style.display = "flex";
  const bw = bar.offsetWidth;
  const bh = bar.offsetHeight;
  const b = boundsFor(rect);
  // 与工具条一致：在选区上水平居中，保证三条视觉中线对齐
  const bx = clampX(b, rect.x + (rect.w - bw) / 2, bw);

  // 与工具条分居选区两侧：工具在上则操作栏放下方，反之亦然；
  // 该侧放不下时先尝试叠放到工具条外侧（左边对齐工具条），再不行就夹在屏内，
  // 始终不跨出选区所在的那块显示器
  const toolsAbove = tools.dataset.above !== "0";
  const toolsTop = parseFloat(tools.style.top) || 0;
  const opposite = toolsAbove ? rect.y + rect.h + 10 : rect.y - bh - 10;
  const beyondTools = toolsAbove ? toolsTop - bh - 6 : toolsTop + tools.offsetHeight + 6;
  const fits = (y: number) => y >= b.y0 + 8 && y + bh <= b.y1 - 8;
  let by = opposite;
  if (!fits(by) && fits(beyondTools)) by = beyondTools;
  bar.style.left = `${bx}px`;
  bar.style.top = `${clampY(b, by, bh)}px`;
}

function hitTest(x: number, y: number): string | null {
  if (rect.w < 1) return null;
  for (const h of handlePoints(rect)) {
    if (Math.abs(x - h.x) <= HANDLE && Math.abs(y - h.y) <= HANDLE) return h.id;
  }
  if (x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h) return "move";
  return null;
}

const insideSel = (x: number, y: number) =>
  rect.w >= 2 && x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;

function setRectFromDrag(x0: number, y0: number, x1: number, y1: number) {
  rect = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
}

function resizeFrom(handle: string, cx: number, cy: number) {
  let left = startRect.x,
    top = startRect.y,
    right = startRect.x + startRect.w,
    bottom = startRect.y + startRect.h;
  if (handle.includes("w")) left = cx;
  if (handle.includes("e")) right = cx;
  if (handle.includes("n")) top = cy;
  if (handle.includes("s")) bottom = cy;
  const x = clamp(Math.min(left, right), 0, canvasW);
  const y = clamp(Math.min(top, bottom), 0, canvasH);
  rect = {
    x,
    y,
    w: clamp(Math.abs(right - left), 0, canvasW - x),
    h: clamp(Math.abs(bottom - top), 0, canvasH - y),
  };
}

// ---------- 鼠标 ----------
canvas.addEventListener("mousedown", (e) => {
  if (e.button !== 0 || busy) return;
  // 开始在画布上操作 → 收起译文层（否则它会挡住选框/工具）
  hideTransLayer();
  // 用户开始在这块屏上操作 → 在这里预热 OCR（多屏时未必是打开时光标所在的那块屏）
  prewarmOcr();
  const x = e.clientX,
    y = e.clientY;

  // 自动框选模式：当前框的是鼠标悬停的窗口。
  // 先“按住”不动作 —— 单击=锁定该窗口，拖动超过阈值=改为手动画框。
  if (autoMode && tool === "select" && rect.w >= 2) {
    startX = x;
    startY = y;
    startRect = { ...rect };
    mode = "auto";
    return;
  }
  // 没有悬停到窗口（鼠标在桌面/任务栏上）→ 直接手动画框，退出自动模式
  if (autoMode) autoMode = false;

  // 还没有选区：任何工具都先拉选区
  if (rect.w < 2) {
    mode = "new";
    startX = x;
    startY = y;
    rect = { x, y, w: 0, h: 0 };
    render();
    return;
  }

  if (tool === "select") {
    const hit = hitTest(x, y);
    startX = x;
    startY = y;
    startRect = { ...rect };
    if (hit === "move") mode = "move";
    else if (hit) {
      mode = "resize";
      activeHandle = hit;
    } else {
      mode = "new";
      rect = { x, y, w: 0, h: 0 };
      hideAiPanel(); // 重新框选时收起上一次的 AI 回答
    }
    render();
    return;
  }

  if (!insideSel(x, y)) return;

  // 标注工具
  if (tool === "text") {
    startTextInput(x, y);
    return;
  }
  mode = "draw";
  startX = x;
  startY = y;
  if (tool === "rect" || tool === "highlight") {
    drawing = { kind: tool, rect: { x, y, w: 0, h: 0 }, color, w: lineWidth };
  } else if (tool === "arrow") {
    drawing = { kind: "arrow", x1: x, y1: y, x2: x, y2: y, color, w: lineWidth };
  } else if (tool === "pen") {
    drawing = { kind: "pen", pts: [{ x, y }], color, w: lineWidth };
  }
  render();
});

window.addEventListener("mousemove", (e) => {
  const x = e.clientX,
    y = e.clientY;
  if (!mode) {
    canvas.style.cursor = tool === "select" ? "default" : "crosshair";
    // 自动框选：鼠标移到哪个窗口上，选区就贴到哪个窗口
    if (autoMode && tool === "select" && e.target === canvas) updateHover(x, y);
    return;
  }
  if (mode === "auto") {
    // 按住后移动超过 3px：转为手动画框（从按下点开始）
    if (Math.abs(x - startX) + Math.abs(y - startY) > 3) {
      autoMode = false;
      hoverKey = "";
      mode = "new";
      rect = { x: startX, y: startY, w: 0, h: 0 };
      setRectFromDrag(startX, startY, x, y);
      render();
    }
    return;
  }
  if (mode === "new") setRectFromDrag(startX, startY, x, y);
  else if (mode === "move") {
    rect = {
      x: clamp(startRect.x + (x - startX), 0, canvasW - startRect.w),
      y: clamp(startRect.y + (y - startY), 0, canvasH - startRect.h),
      w: startRect.w,
      h: startRect.h,
    };
  } else if (mode === "resize") resizeFrom(activeHandle, x, y);
  else if (mode === "draw" && drawing) {
    if (drawing.kind === "rect" || drawing.kind === "highlight") {
      drawing.rect = { x: Math.min(startX, x), y: Math.min(startY, y), w: Math.abs(x - startX), h: Math.abs(y - startY) };
    } else if (drawing.kind === "arrow") {
      drawing.x2 = x;
      drawing.y2 = y;
    } else if (drawing.kind === "pen") {
      drawing.pts.push({ x, y });
    }
  }
  render();
});

window.addEventListener("mouseup", () => {
  if (!mode) return;
  if (mode === "auto") {
    // 只是单击（没有拖动）：锁定当前悬停的窗口，进入普通框选交互
    mode = null;
    autoMode = false;
    render();
    return;
  }
  if (mode === "draw" && drawing) {
    commit(drawing);
  }
  const wasDraw = mode === "draw";
  mode = null;
  drawing = null;
  if (!wasDraw && (rect.w < 2 || rect.h < 2)) {
    rect = { x: 0, y: 0, w: 0, h: 0 };
    // 选区被清空 → 回到“自动框选窗口”模式
    autoMode = true;
    hoverKey = "";
  }
  render();
});

const contains = (b: { x: number; y: number; w: number; h: number }, x: number, y: number) =>
  x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;

/** 按 z 序找到包含光标的顶层窗口。 */
function topWindowAt(x: number, y: number): WinBox | null {
  for (const top of winBoxes) {
    if (contains(top, x, y)) return top;
  }
  return null;
}

/** 顶层窗口里最“内部”的子窗口（Rust 侧已按深度从深到浅排好，第一个命中即最内层）。 */
function innerBoxAt(top: WinBox, x: number, y: number): WinBox {
  return top.children?.find((c) => contains(c, x, y)) ?? top;
}

/** 悬停命中：先贴到窗口/子窗口，鼠标停下后再用 UIA 细化到元素级。 */
function updateHover(x: number, y: number) {
  const top = topWindowAt(x, y);
  if (!top) {
    lastUia = null;
    lastUiaTop = 0;
    uiaGen++;
    if (hoverKey !== "") {
      hoverKey = "";
      rect = { x: 0, y: 0, w: 0, h: 0 };
      render();
    }
    return;
  }
  // 光标还停在刚才识别出的元素里：保持元素级选区（不被窗口/子窗口覆盖）
  if (lastUia && lastUiaTop === top.hwnd && contains(lastUia, x, y)) return;
  lastUia = null;
  const inner = innerBoxAt(top, x, y);
  const key = `${top.hwnd}:${inner.x},${inner.y},${inner.w},${inner.h}`;
  if (key !== hoverKey) {
    hoverKey = key;
    rect = { x: inner.x, y: inner.y, w: inner.w, h: inner.h };
    render();
  }
  scheduleUia(top, x, y);
}

/** 防抖后向 Rust 请求光标处的 UIA 元素（鼠标停下才查，避免每动一下都跨进程调用）。 */
function scheduleUia(top: WinBox, x: number, y: number) {
  if (!top.hwnd) return;
  const gen = ++uiaGen;
  clearTimeout(uiaTimer);
  uiaTimer = window.setTimeout(() => {
    void runUia(gen, top, x, y);
  }, 70);
}

type UiaHit = { x: number; y: number; w: number; h: number; name: string; role: string };

async function runUia(gen: number, top: WinBox, x: number, y: number) {
  const s = scale > 0 ? scale : 1;
  const ax = Math.round(originX + x * s);
  const ay = Math.round(originY + y * s);
  let r: UiaHit | null = null;
  try {
    r = await invoke<UiaHit | null>("uia_element_at", { hwnd: top.hwnd, x: ax, y: ay });
  } catch {
    return;
  }
  if (!r || gen !== uiaGen || !autoMode || mode !== null) return;
  const bx = (r.x - originX) / s;
  const by = (r.y - originY) / s;
  const bw = r.w / s;
  const bh = r.h / s;
  if (bw < 6 || bh < 6) return;
  if (!(x >= bx && x <= bx + bw && y >= by && y <= by + bh)) return;
  // 只接受比当前窗口/子窗口更精细的元素
  if (rect.w * rect.h > 0 && bw * bh >= rect.w * rect.h) return;
  lastUia = { x: bx, y: by, w: bw, h: bh };
  lastUiaTop = top.hwnd;
  rect = { ...lastUia };
  // UIA 只用来把选区细化到元素；框选界面上不显示元素名称/类型，也不显示尺寸。
  hoverKey = `uia:${r.x},${r.y},${r.w},${r.h}`;
  render();
}

canvas.addEventListener("dblclick", () => {
  if (rect.w >= 2) doCopy();
});

// ---------- 文字输入 ----------
function startTextInput(x: number, y: number) {
  textInput.style.display = "block";
  textInput.style.left = `${x}px`;
  textInput.style.top = `${y}px`;
  textInput.style.color = color;
  textInput.style.fontSize = `${Math.max(14, lineWidth * 4)}px`;
  textInput.value = "";
  textInput.dataset.x = String(x);
  textInput.dataset.y = String(y);
  textInput.focus();
}
function endTextInput(commitIt: boolean) {
  const t = textInput.value.trim();
  const x = Number(textInput.dataset.x);
  const y = Number(textInput.dataset.y);
  textInput.style.display = "none";
  if (commitIt && t) {
    commit({ kind: "text", x, y, text: t, color, size: Math.max(14, lineWidth * 4) });
  }
  textInput.value = "";
  render();
}
textInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") endTextInput(true);
  else if (e.key === "Escape") endTextInput(false);
});
textInput.addEventListener("blur", () => endTextInput(true));

// ---------- 撤销/重做 ----------
function commit(a: Ann) {
  annotations.push(a);
  redoStack = [];
}
function undo() {
  const a = annotations.pop();
  if (a) redoStack.push(a);
  render();
}
function redo() {
  const a = redoStack.pop();
  if (a) annotations.push(a);
  render();
}

/** 当前文字选区是否落在某个面板里（译文 / AI 回答）——此时 Ctrl+C 应复制文字而不是图片。 */
function selectionInside(el: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
  const node = sel.anchorNode.nodeType === Node.TEXT_NODE ? sel.anchorNode.parentNode : sel.anchorNode;
  return !!node && el.contains(node);
}

// ---------- 键盘 ----------
window.addEventListener("keydown", (e) => {
  if (textInput.style.display === "block") return;
  // 在 AI 追问输入框里打字：不触发工具快捷键 / Enter 复制图片。
  if ((e.target as HTMLElement | null)?.closest("#aiComposer")) return;
  const mod = e.ctrlKey || e.metaKey;
  // 面板里选中了文字：让浏览器执行原生复制，别被「复制图片」拦截。
  if (mod && e.key.toLowerCase() === "c" && (selectionInside(transLayer) || selectionInside(aiPanel))) {
    return;
  }
  // 工具快捷键（无修饰键）：V 选择 / R 矩形 / A 箭头 / P 画笔 / T 文字 / H 高亮
  if (!mod && !e.altKey) {
    const map: Record<string, Tool> = { v: "select", r: "rect", a: "arrow", p: "pen", t: "text", h: "highlight" };
    const tl = map[e.key.toLowerCase()];
    if (tl) {
      e.preventDefault();
      setTool(tl);
      return;
    }
  }
  // 方向键微调选区（Shift 每次 10px）
  if (e.key.startsWith("Arrow") && rect.w >= 2) {
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    if (e.key === "ArrowLeft") rect.x = clamp(rect.x - step, 0, canvasW - rect.w);
    else if (e.key === "ArrowRight") rect.x = clamp(rect.x + step, 0, canvasW - rect.w);
    else if (e.key === "ArrowUp") rect.y = clamp(rect.y - step, 0, canvasH - rect.h);
    else if (e.key === "ArrowDown") rect.y = clamp(rect.y + step, 0, canvasH - rect.h);
    render();
    return;
  }
  if (mod && e.key.toLowerCase() === "c" && rect.w >= 2) {
    e.preventDefault();
    doCopy();
  } else if (mod && e.key.toLowerCase() === "t" && rect.w >= 2) {
    e.preventDefault();
    doTranslate();
  } else if (mod && e.key.toLowerCase() === "s" && rect.w >= 2) {
    e.preventDefault();
    doSave();
  } else if (e.key === "Escape") {
    // 译文覆盖层优先关闭，再退整个框选窗
    if (!transLayer.hidden) hideTransLayer();
    else closeOverlay();
  } else if (e.key === "Enter" && rect.w >= 2) doCopy();
  else if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) undo();
  else if (mod && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) redo();
});

// ---------- 导出 ----------
function physRect() {
  const s = bgW() / window.innerWidth;
  return {
    x: Math.max(0, Math.round(rect.x * s)),
    y: Math.max(0, Math.round(rect.y * s)),
    w: Math.max(1, Math.round(rect.w * s)),
    h: Math.max(1, Math.round(rect.h * s)),
  };
}

const CANVAS_FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';

/** 把当前译文按行框画进导出图（与屏幕上 #transLayer 的覆盖效果一致）。 */
function drawTranslatedRegion(g: CanvasRenderingContext2D, p: { w: number; h: number }) {
  const dark = document.documentElement.dataset.theme === "dark";
  g.fillStyle = dark ? "rgba(28,28,30,0.94)" : "rgba(255,255,255,0.96)";
  g.fillRect(0, 0, p.w, p.h);
  g.fillStyle = dark ? "#f5f5f7" : "#1d1d1f";
  g.textAlign = "left";
  g.textBaseline = "middle";
  for (const it of transItems) {
    if (!it.text) continue;
    let fs = it.box.h * 0.82;
    g.font = `500 ${fs}px ${CANVAS_FONT}`;
    const tw = g.measureText(it.text).width;
    if (tw > it.box.w && tw > 0) fs = Math.max(6, fs * (it.box.w / tw));
    g.font = `500 ${fs}px ${CANVAS_FONT}`;
    g.fillText(it.text, it.box.x, it.box.y + it.box.h / 2);
  }
}

/** 合成底图 + 标注，返回物理像素 canvas。 */
function exportCanvas(): HTMLCanvasElement {
  const s = bgW() / window.innerWidth;
  const p = physRect();
  const c = document.createElement("canvas");
  c.width = p.w;
  c.height = p.h;
  const g = c.getContext("2d")!;
  g.drawImage(bg, p.x, p.y, p.w, p.h, 0, 0, p.w, p.h);
  // 切到「原文」视图时导出原图，保证复制/保存的结果与屏幕所见一致。
  if (!transLayer.hidden && !showingOriginal && transItems.length) drawTranslatedRegion(g, p);
  const map: MapFn = (pt) => [(pt.x - rect.x) * s, (pt.y - rect.y) * s];
  g.save();
  g.beginPath();
  g.rect(0, 0, p.w, p.h);
  g.clip();
  for (const a of annotations) drawAnn(g, a, map, s);
  g.restore();
  return c;
}

/** 只取底图（不含标注）的物理像素 canvas，用于 OCR，文字层坐标与底图精确对齐。 */
function bgRegionCanvas(): HTMLCanvasElement {
  const p = physRect();
  const c = document.createElement("canvas");
  c.width = p.w;
  c.height = p.h;
  c.getContext("2d")!.drawImage(bg, p.x, p.y, p.w, p.h, 0, 0, p.w, p.h);
  return c;
}

async function canvasBytes(c: HTMLCanvasElement): Promise<number[]> {
  const blob: Blob = await new Promise((r) => c.toBlob((b) => r(b!), "image/png"));
  const buf = new Uint8Array(await blob.arrayBuffer());
  return Array.from(buf);
}

async function doCopy() {
  if (busy) return;
  busy = true;
  try {
    status(t("copiedClipboard"), 2000, "ok");
    // 无标注且没有译文层（或正处于「原文」视图）时才走 Rust 的原始像素路径；
    // 有译文且正在显示译文时需合成后再复制。
    if (annotations.length === 0 && (transLayer.hidden || showingOriginal)) {
      await invoke("clip_region_to_clipboard", { ...physRect() });
    } else {
      const bytes = await canvasBytes(exportCanvas());
      await invoke("copy_png_to_clipboard", { bytes });
    }
    closeOverlay();
  } catch (e) {
    status(t("copyFailed", { err: e }), 3000, "err");
    busy = false;
  }
}

function hideAiPanel() {
  aiPanel.style.display = "none";
}

/** AI 回答面板贴着选区：优先放右侧，放不下放左侧，再不行贴在选区内右侧。 */
function positionAiPanel() {
  if (aiPanel.style.display === "none") return;
  const pw = aiPanel.offsetWidth;
  const ph = aiPanel.offsetHeight;
  let px = rect.x + rect.w + 12;
  if (px + pw > canvasW - 8) px = rect.x - pw - 12;
  if (px < 8) px = rect.x + rect.w - pw - 12;
  px = clamp(px, 8, Math.max(8, canvasW - pw - 8));
  let py = rect.y;
  if (py + ph > canvasH - 8) py = canvasH - ph - 8;
  py = clamp(py, 8, Math.max(8, canvasH - ph - 8));
  aiPanel.style.left = `${px}px`;
  aiPanel.style.top = `${py}px`;
}

/** 清空当前对话（开始新一轮识图 / 重置框选时）。 */
function resetAiChat() {
  aiGen++;
  aiBody.textContent = "";
  aiMessages = [];
  aiAnswer = "";
  aiBusy = false;
  aiInput.value = "";
  autoGrowAiInput();
  setAiComposerEnabled(false);
}

/** 首轮识图成功前不允许追问，避免没有上下文地空聊。 */
function setAiComposerEnabled(on: boolean) {
  aiInput.disabled = !on;
  aiSend.disabled = !on;
}

function appendAiMsg(
  role: "user" | "assistant",
  text: string,
  kind?: "loading" | "error",
): HTMLDivElement {
  const msg = document.createElement("div");
  msg.className = `ai-msg ${role}${kind ? ` ${kind}` : ""}`;
  const bubble = document.createElement("div");
  bubble.className = "ai-bubble";
  bubble.textContent = text;
  msg.appendChild(bubble);
  aiBody.appendChild(msg);
  aiBody.scrollTop = aiBody.scrollHeight;
  positionAiPanel();
  return msg;
}

function autoGrowAiInput() {
  aiInput.style.height = "auto";
  // border-box 下 scrollHeight 不含上下边框，补 2px 才不会出现细滚动条。
  aiInput.style.height = `${Math.min(aiInput.scrollHeight + 2, 96)}px`;
  positionAiPanel();
}

/** 把选区图像（含标注）发给视觉大模型识别；成功后保留这一轮（含图）作为对话历史。 */
async function doAiImage() {
  if (busy || aiBusy) return;
  if (rect.w < 2 || rect.h < 2) return;
  busy = true;
  hideTransLayer();
  resetAiChat();
  const gen = aiGen;
  aiPanel.style.display = "flex";
  appendAiMsg("user", t("aiImageSent"));
  const loading = appendAiMsg("assistant", t("aiLoading"), "loading");
  positionAiPanel();
  try {
    const bytes = await canvasBytes(exportCanvas());
    const imageB64 = bytesToBase64(bytes);
    // 提示词留空 → Rust 使用主窗配置的「识图提示词」，未配置则用内置默认；
    // 返回值同时带回实际使用的提示词，续聊时原样放回历史。
    const reply = await invoke<{ answer: string; prompt: string }>("llm_chat_image", {
      imageB64,
      prompt: "",
      lang: document.documentElement.lang,
    });
    loading.remove();
    if (gen !== aiGen) return;
    aiAnswer = reply.answer;
    aiMessages = [
      {
        role: "user",
        content: [
          { type: "text", text: reply.prompt },
          { type: "image_url", image_url: { url: `data:image/png;base64,${imageB64}` } },
        ],
      },
      { role: "assistant", content: reply.answer },
    ];
    appendAiMsg("assistant", reply.answer);
    setAiComposerEnabled(true);
    autoGrowAiInput();
  } catch (e) {
    loading.remove();
    if (gen !== aiGen) return;
    aiAnswer = "";
    appendAiMsg("assistant", t("aiFailed", { err: e }), "error");
    setAiComposerEnabled(false);
  } finally {
    busy = false;
    if (gen === aiGen) positionAiPanel();
  }
}

/** 在识图结果上继续追问：带上完整历史（含首轮截图）再请求一次。 */
async function sendAiFollowup() {
  if (aiBusy) return;
  const text = aiInput.value.trim();
  if (!text || aiMessages.length === 0) return;
  const gen = aiGen;
  aiInput.value = "";
  autoGrowAiInput();
  appendAiMsg("user", text);
  aiMessages.push({ role: "user", content: text });
  aiBusy = true;
  setAiComposerEnabled(false);
  const loading = appendAiMsg("assistant", t("aiThinking"), "loading");
  try {
    const answer = await invoke<string>("llm_chat_messages", { messages: aiMessages });
    loading.remove();
    if (gen !== aiGen) return;
    aiMessages.push({ role: "assistant", content: answer });
    aiAnswer = answer;
    appendAiMsg("assistant", answer);
  } catch (e) {
    loading.remove();
    if (gen !== aiGen) return;
    // 失败的一轮不留在历史里，避免下次追问带着一条没有回答的用户消息。
    aiMessages.pop();
    appendAiMsg("assistant", t("aiRequestFailed", { err: e }), "error");
  } finally {
    if (gen === aiGen) {
      aiBusy = false;
      setAiComposerEnabled(aiMessages.length > 0);
      aiInput.focus();
      positionAiPanel();
    }
  }
}

/** PNG 字节 → base64（分块拼接，避免大图触发调用栈溢出）。 */
function bytesToBase64(bytes: number[]): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.slice(i, i + CHUNK));
  }
  return btoa(bin);
}

aiCopy.addEventListener("click", async () => {
  if (!aiAnswer) return;
  await writeText(aiAnswer);
  status(t("copiedAnswer"), 1500, "ok");
});
aiClose.addEventListener("click", hideAiPanel);

aiComposer.addEventListener("submit", (e) => {
  e.preventDefault();
  void sendAiFollowup();
});
aiInput.addEventListener("input", autoGrowAiInput);
aiInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    void sendAiFollowup();
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    hideAiPanel();
  }
});

// ---------- 翻译：OCR 选区文字 → 大模型逐行翻译 → 原位覆盖 ----------
type OcrLine = { text: string; box: { x: number; y: number; w: number; h: number } };

/** 同步「原文 / 译文」切换按钮的文案：按钮写的是点击后要去往的视图。 */
function markTransToggle() {
  const label = showingOriginal ? t("showTranslation") : t("showOriginal");
  const tip = showingOriginal ? t("showTranslationTip") : t("showOriginalTip");
  transToggleLabel.textContent = label;
  transToggleBtn.title = tip;
  transToggleBtn.setAttribute("aria-label", tip);
}

/** 新译文出现时回到「译文」视图（切换按钮始终在译文层的工具条里）。 */
function showTransToggle() {
  showingOriginal = false;
  transLayer.classList.remove("show-original");
  markTransToggle();
}

function hideTransToggle() {
  showingOriginal = false;
  transLayer.classList.remove("show-original");
}

/** 在译文与原图之间切换：仅隐藏行文字与毛玻璃底，选区本身与操作栏保持可用。 */
function toggleTransView() {
  if (transLayer.hidden) return;
  showingOriginal = !showingOriginal;
  transLayer.classList.toggle("show-original", showingOriginal);
  markTransToggle();
}

function hideTransLayer() {
  transLayer.hidden = true;
  transBody.textContent = "";
  translatedText = "";
  transItems = [];
  hideTransToggle();
}

/** 等待动画贴着选区中心，并限制在选区所在屏内。 */
function positionTransLoading() {
  const w = transLoading.offsetWidth;
  const h = transLoading.offsetHeight;
  const b = boundsFor(rect);
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  transLoading.style.left = `${clamp(
    cx,
    b.x0 + w / 2 + 8,
    Math.max(b.x0 + w / 2 + 8, b.x1 - w / 2 - 8),
  )}px`;
  transLoading.style.top = `${clamp(
    cy,
    b.y0 + h / 2 + 8,
    Math.max(b.y0 + h / 2 + 8, b.y1 - h / 2 - 8),
  )}px`;
}

function showTransLoading(msg: string) {
  transLoadingText.textContent = msg;
  transLoading.hidden = false;
  positionTransLoading();
}

function hideTransLoading() {
  transLoading.hidden = true;
}

/** 把译文按 OCR 行框铺到选区上：整块盖住原内容，每行按框宽高缩放贴合。 */
function renderTranslation(lines: OcrLine[], out: string[]) {
  const s = scale > 0 ? scale : 1;
  transLayer.style.left = `${rect.x}px`;
  transLayer.style.top = `${rect.y}px`;
  transLayer.style.width = `${rect.w}px`;
  transLayer.style.height = `${rect.h}px`;
  transBody.textContent = "";
  // 必须先显示再量尺寸：display:none 时 scrollWidth/scrollHeight 都是 0，
  // 缩放系数会算成 1，文字会以 64px 原尺寸堆在左上角。
  transLayer.hidden = false;
  const parts: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const text = (out[i] ?? "").trim();
    parts.push(text);
    const w = Math.max(1, l.box.w / s);
    const h = Math.max(1, l.box.h / s);

    const row = document.createElement("div");
    row.className = "trans-line";
    row.style.left = `${l.box.x / s}px`;
    row.style.top = `${l.box.y / s}px`;
    row.style.width = `${w}px`;
    row.style.height = `${h}px`;

    const span = document.createElement("span");
    span.textContent = text;
    span.style.fontSize = "64px";
    row.appendChild(span);
    transBody.appendChild(row);

    // 以 64px 量出自然尺寸，再整体缩放到原文字框内（保持纵横比，避免拉伸变形）。
    const nw = Math.max(1, span.scrollWidth);
    const nh = Math.max(1, span.scrollHeight);
    const k = Math.min(w / nw, h / nh, 1);
    span.style.transform = `scale(${k})`;
  }

  translatedText = parts.join("\n");
  transItems = lines.map((l, i) => ({
    text: (out[i] ?? "").trim(),
    box: { ...l.box },
  }));
  showTransToggle();
}

async function doTranslate() {
  if (busy) return;
  if (rect.w < 2 || rect.h < 2) return;
  busy = true;
  hideTransLayer();
  hideAiPanel();
  try {
    showTransLoading(t("detectingText"));
    setOcrProgress((phase, cur, total) => {
      if (phase === "det") showTransLoading(t("detectingText"));
      else showTransLoading(t("ocrProgress", { cur, total }));
    });
    const lines = await ocrLines(bgRegionCanvas());
    if (!lines.length) {
      hideTransLoading();
      status(t("noText"), 2500);
      return;
    }
    showTransLoading(t("translating"));
    const out = await invoke<string[]>("llm_translate", {
      lines: lines.map((l) => l.text),
      direction: transDir,
    });
    if (!out.length) {
      hideTransLoading();
      status(t("translateEmpty"), 2500, "err");
      return;
    }
    hideTransLoading();
    renderTranslation(lines, out);
    status("", 1);
  } catch (e) {
    hideTransLoading();
    status(t("translateFailed", { err: e }), 3000, "err");
  } finally {
    hideTransLoading();
    setOcrProgress(null);
    busy = false;
  }
}

transToggleBtn.addEventListener("click", toggleTransView);
transCopy.addEventListener("click", async () => {
  if (!translatedText) return;
  await writeText(translatedText);
  status(t("copiedTranslation"), 1500, "ok");
});
transClose.addEventListener("click", hideTransLayer);

async function doExtract() {
  if (busy) return;
  busy = true;
  hideTransLayer();
  try {
    status(t("detectingText"), 0);
    // OCR 逐行识别时实时反馈进度（det → rec k/N），避免误以为卡死。
    setOcrProgress((phase, cur, total) => {
      if (phase === "det") status(t("detectingText"), 0);
      else status(t("ocrProgress", { cur, total }), 0);
    });
    const lines = await ocrLines(bgRegionCanvas());
    if (!lines.length) {
      status(t("noText"), 2500);
      return;
    }
    // 识别完不再停留在全屏覆盖窗里：把框选图片（含标注）、文字和逐行包围盒交给主窗，
    // 主窗切到「识别结果」视图（图片在左、文字在右），退出全屏。
    const text = lines.map((l) => l.text).join("\n");
    const image = exportCanvas().toDataURL("image/png");
    status("", 1);
    await invoke("show_ocr_result", {
      image,
      text,
      lines: lines.map((l) => ({
        text: l.text,
        x: l.box.x,
        y: l.box.y,
        w: l.box.w,
        h: l.box.h,
      })),
    });
    closeOverlay();
  } catch (e) {
    status(t("extractFailed", { err: e }), 3000, "err");
  } finally {
    setOcrProgress(null);
    busy = false;
  }
}

async function doSave() {
  if (busy) return;
  busy = true;
  try {
    const bytes = await canvasBytes(exportCanvas());
    const path = await invoke<string>("save_png_default", { bytes });
    status(t("saved", { path }), 3000, "ok");
  } catch (e) {
    status(t("saveFailed", { err: e }), 3000, "err");
  }
  busy = false;
}

// ---------- 工具栏 ----------
function setTool(t: Tool) {
  tool = t;
  hideTransLayer();
  // 选了标注工具就退出“自动框选窗口”，否则鼠标一动选区会跟着变
  if (t !== "select") {
    autoMode = false;
    hoverKey = "";
  }
  for (const b of tools.querySelectorAll("[data-tool]")) {
    const on = (b as HTMLElement).dataset.tool === t;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
  canvas.style.cursor = t === "select" ? "default" : "crosshair";
  render();
}

tools.addEventListener("click", (e) => {
  const t = (e.target as HTMLElement).closest("button") as HTMLButtonElement | null;
  if (!t) return;
  if (t.dataset.tool) {
    setTool(t.dataset.tool as Tool);
  } else if (t.dataset.color) {
    color = t.dataset.color;
    for (const b of tools.querySelectorAll("[data-color]")) {
      b.classList.toggle("on", b === t);
      b.setAttribute("aria-pressed", String(b === t));
    }
    textInput.style.color = color;
  } else if (t.id === "undo") undo();
  else if (t.id === "redo") redo();
});
widthRange.addEventListener("input", () => (lineWidth = Number(widthRange.value)));

bar.addEventListener("click", (e) => {
  const t = (e.target as HTMLElement).closest("button") as HTMLButtonElement | null;
  if (!t) return;
  const act = t.dataset.act;
  if (act === "dir") {
    transDir = transDir === "en2zh" ? "zh2en" : "en2zh";
    try {
      localStorage.setItem(TRANS_DIR_KEY, transDir);
    } catch {
      /* ignore */
    }
    markTransDir();
    // 方向变了，旧译文不再对应当前选择；收起，等用户重新点「翻译」。
    hideTransLayer();
    return;
  }
  if (act === "copy") doCopy();
  else if (act === "extract") doExtract();
  else if (act === "translate") doTranslate();
  else if (act === "ai") doAiImage();
  else if (act === "save") doSave();
  else if (act === "cancel") closeOverlay();
});

// ---------- 初始化 ----------
function testPattern(): string {
  const c = document.createElement("canvas");
  c.width = 1280;
  c.height = 800;
  const g = c.getContext("2d")!;
  const grad = g.createLinearGradient(0, 0, 1280, 800);
  grad.addColorStop(0, "#2c2c2e");
  grad.addColorStop(1, "#1c1c1e");
  g.fillStyle = grad;
  g.fillRect(0, 0, 1280, 800);
  g.fillStyle = "rgba(255,255,255,0.85)";
  g.font = "28px system-ui, sans-serif";
  g.fillText("eSearch · Tauri overlay (placeholder)", 60, 90);
  g.font = "18px system-ui, sans-serif";
  g.fillStyle = "rgba(255,255,255,0.55)";
  g.fillText(t("placeholderHint"), 60, 130);
  for (let i = 0; i < 6; i++) {
    g.fillStyle = `rgba(10, 132, 255, ${0.08 + (i % 3) * 0.05})`;
    g.fillRect(80 + i * 180, 260 + (i % 3) * 120, 150, 90);
  }
  return c.toDataURL("image/png");
}

// ---------- 载入截图 / 显示 / 复用同一覆盖窗 ----------
let ocrPrewarmed = false;

/**
 * 关闭覆盖窗（实际是 hide，供下次复用）。
 *
 * 隐藏的窗口会保留最后一次合成出来的画面，下次 `show()` 时会先把这一帧呈现出来，
 * 然后才轮到新绘制的内容 —— 若最后一帧还是上一张截图，用户就会在每次开始截图时
 * “闪一下上次的截图”。所以这里先铺一层纯色遮罩盖住整个窗口，等它真正绘制出来
 * （连续两个 rAF）再隐藏；下次打开最多闪一帧深色底，不会再出现旧截图。
 */
let closing = false;
let closeToken = 0;
function closeOverlay() {
  if (closing) return;
  closing = true;
  const token = ++closeToken;
  veil.hidden = false;
  let done = false;
  const finish = () => {
    // 期间若又收到新的 clip-show（openShot 会复位 closing / 换 token），这次关闭就作废，
    // 否则旧的延时任务可能把刚打开的新窗口又隐藏掉。
    if (done || !closing || token !== closeToken) return;
    done = true;
    invoke("close_clip_window").catch(() => {});
  };
  // 第一次 rAF 回调后才绘制遮罩，第二次回调说明这一帧已提交给合成器。
  requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(finish, 0)));
  // 兜底：若 rAF 被节流（窗口已不可见等），不能卡住关闭。
  setTimeout(finish, 120);
}

// 每次新截图前重置所有交互状态（复用覆盖窗时用）。
function resetState() {
  hideAiPanel();
  hideTransLayer();
  hideTransLoading();
  resetAiChat();
  rect = { x: 0, y: 0, w: 0, h: 0 };
  annotations = [];
  redoStack = [];
  drawing = null;
  busy = false;
  tool = "select";
  mode = null;
  // 自动框选窗口：每次打开都重新开始，窗口列表由 loadWindows() 重新采集
  autoMode = true;
  winBoxes = [];
  hoverKey = "";
  lastUia = null;
  lastUiaTop = 0;
  uiaGen++;
  clearTimeout(uiaTimer);
  document
    .querySelectorAll("#tools button[data-tool]")
    .forEach((b) => b.classList.toggle("on", b.getAttribute("data-tool") === "select"));
  canvas.style.cursor = "crosshair";
  bar.style.display = "none";
  tools.style.display = "none";
}

// 取当前截图原始像素并绘制到 canvas（不负责显示窗口）。返回是否拿到了真实截图。
// Rust 返回 [w LE][h LE][RGBA...]：零 PNG 编码/解码，直接造 ImageBitmap。
async function loadShot(): Promise<boolean> {
  let gotShot = false;
  try {
    const buf = await invoke<ArrayBuffer>("get_clip_image_rgba");
    if (buf && buf.byteLength > 8) {
      const dv = new DataView(buf);
      const w = dv.getUint32(0, true);
      const h = dv.getUint32(4, true);
      if (buf.byteLength >= 8 + w * h * 4) {
        const pixels = new Uint8ClampedArray(buf, 8, w * h * 4);
        bg = await createImageBitmap(new ImageData(pixels, w, h));
        gotShot = true;
      }
    }
  } catch {
    gotShot = false;
  }
  if (!gotShot) {
    const img = new Image();
    img.src = testPattern();
    await img.decode();
    bg = img;
  }
  fitCanvas();
  render();
  return gotShot;
}

type RawBox = {
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  hwnd?: number;
  children?: RawBox[];
};

/** 取回抓屏时采集的窗口矩形（绝对物理像素 → 覆盖窗内 CSS），并把光标所在窗口先框上。 */
async function loadWindows() {
  try {
    const info = await invoke<{
      windows: RawBox[];
      cursor: [number, number] | null;
      origin: [number, number];
      displays?: { x: number; y: number; w: number; h: number }[];
    }>("get_clip_windows");
    const s = scale > 0 ? scale : 1;
    originX = info.origin?.[0] ?? 0;
    originY = info.origin?.[1] ?? 0;
    monitors = (info.displays || []).map((d) => ({
      x: (d.x - originX) / s,
      y: (d.y - originY) / s,
      w: d.w / s,
      h: d.h / s,
    }));
    const mapBox = (r: RawBox): WinBox => ({
      x: (r.x - originX) / s,
      y: (r.y - originY) / s,
      w: r.w / s,
      h: r.h / s,
      title: r.title,
      hwnd: r.hwnd ?? 0,
      children: (r.children || []).map(mapBox),
    });
    winBoxes = (info.windows || []).map(mapBox);
    // 打开时鼠标停在哪就框哪个窗口（不必先动一下鼠标）
    if (info.cursor) {
      updateHover((info.cursor[0] - originX) / s, (info.cursor[1] - originY) / s);
    }
  } catch {
    winBoxes = [];
  }
}

async function showOverlay() {
  try {
    await invoke("show_clip_window");
  } catch {
    /* ignore */
  }
  // 只有一个跨屏覆盖窗，打开即后台预热 OCR 模型（整个应用只加载一份）。
  prewarmOcr();
}

// 页面加载：预建的隐藏窗此时通常还没有截图 → 保持隐藏，等 clip-show 事件再显示；
// 若是“首次现建窗”路径则此时已有截图，直接载入并显示。
async function init() {
  const gotShot = await loadShot();
  if (gotShot) {
    closing = false;
    closeToken++;
    await loadWindows();
    veil.hidden = true;
    await showOverlay();
  }
}

// 复用路径：收到 Rust 的 clip-show 事件后，重置状态、载入新截图、显示。
async function openShot() {
  closing = false;
  closeToken++;
  resetState();
  // 关键顺序：先把新截图绘到画布（此时窗口仍被遮罩盖着），再撤遮罩、再显示。
  // 若先撤遮罩再载图，隐藏窗口会先重绘成画布里的上一张截图，show() 时就会闪它一下。
  await loadShot();
  await loadWindows();
  veil.hidden = true;
  await showOverlay();
}

// 覆盖窗打开即后台预加载 OCR 模型：等用户框选完点「OCR」时基本已就绪（只加载一次）。
function prewarmOcr() {
  if (ocrPrewarmed) return;
  ocrPrewarmed = true;
  setTimeout(async () => {
    try {
      status(t("ocrLoading"), 0);
      await getRunner();
      status(t("ocrReady"), 3000, "ok");
    } catch (e) {
      status(t("ocrLoadFailed", { err: e }), 3000, "err");
    }
  }, 200);
}

// 让 canvas 尺寸跟随窗口。覆盖窗是先创建(小尺寸)再进入全屏的，
// 进入全屏后窗口会触发 resize，这里重设 canvas 尺寸并重绘。
function fitCanvas() {
  if (!bg) return;
  canvasW = window.innerWidth;
  canvasH = window.innerHeight;
  // 缓冲区开到物理像素（innerWidth * dpr），绘制坐标仍用 CSS；render 里 setTransform 缩放。
  dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(canvasW * dpr);
  canvas.height = Math.round(canvasH * dpr);
  canvas.style.width = `${canvasW}px`;
  canvas.style.height = `${canvasH}px`;
  scale = bgW() / canvasW;
  // 若已有选区，缩放坐标以适配新的窗口尺寸
  rect = {
    x: clamp(rect.x, 0, canvasW),
    y: clamp(rect.y, 0, canvasH),
    w: Math.min(rect.w, canvasW - clamp(rect.x, 0, canvasW)),
    h: Math.min(rect.h, canvasH - clamp(rect.y, 0, canvasH)),
  };
}

window.addEventListener("resize", () => {
  // 译文层按旧选区定位，窗口尺寸变化后直接收起，避免错位。
  hideTransLayer();
  fitCanvas();
  render();
  if (!transLoading.hidden) positionTransLoading();
});

init();

// 复用路径：Rust 复用已有覆盖窗时发 clip-show 事件，这里刷新为新截图并显示。
listen("clip-show", () => {
  openShot().catch(() => {
    /* ignore */
  });
}).catch(() => {
  /* ignore */
});

