// 识别结果视图（主窗内的 #view-result）：左侧框选图片上叠透明文字层（可拖选文字），
// 右侧识别文字可选中 / 右键复制 / 右键用选中文字问 AI。
import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { applyI18n, t } from "./i18n";

applyI18n();

type OcrLine = { text: string; x: number; y: number; w: number; h: number };
type Payload = { image: string; text: string; lines: OcrLine[] };

export type ResultView = {
  /** 重新从 Rust 取最近一次识别结果（收到 ocr-result 时调用）。 */
  reload: () => Promise<void>;
  /** 视图变为可见时调用：按当前窗口尺寸重新排版图片与文字层。 */
  onShow: () => void;
};

export function initResultView(): ResultView {
  const root = document.getElementById("view-result")!;
  const img = document.getElementById("result-image") as HTMLImageElement;
  const stage = document.getElementById("result-stage") as HTMLDivElement;
  const canvas = document.getElementById("result-canvas") as HTMLDivElement;
  const layer = document.getElementById("result-textlayer") as HTMLDivElement;
  const countEl = document.getElementById("result-count") as HTMLSpanElement;
  const textEl = document.getElementById("result-text") as HTMLPreElement;
  const copyBtn = document.getElementById("btn-copy-text") as HTMLButtonElement;
  const aiBtn = document.getElementById("btn-ai") as HTMLButtonElement;
  const answerBox = document.getElementById("result-answer") as HTMLDivElement;
  const answerBody = document.getElementById("result-answer-body") as HTMLDivElement;
  const copyAnswerBtn = document.getElementById("btn-copy-answer") as HTMLButtonElement;
  const aiForm = document.getElementById("result-ai-form") as HTMLFormElement;
  const aiInput = document.getElementById("result-ai-input") as HTMLTextAreaElement;
  const aiSend = document.getElementById("result-ai-send") as HTMLButtonElement;
  const ctx = document.getElementById("result-ctx") as HTMLDivElement;

  let currentText = "";
  let currentLines: OcrLine[] = [];
  let lineSpans: HTMLSpanElement[] = [];
  let countTimer = 0;
  let layoutRaf = 0;

  // ---------- AI 对话 ----------
  type ChatMsg = { role: "user" | "assistant"; content: string };
  let chat: ChatMsg[] = [];
  let lastAnswer = "";
  let aiBusy = false;
  /** 对话代次：重新识别 / 开始新一轮提问后，旧请求的回包直接丢弃。 */
  let chatGen = 0;

  // ---------- 数据 ----------
  function setCount() {
    const n = currentLines.length || (currentText ? currentText.split("\n").length : 0);
    countEl.textContent = currentText
      ? t("resultLines", { n, chars: currentText.length })
      : t("noText");
  }

  function flashCount(msg: string) {
    window.clearTimeout(countTimer);
    countEl.textContent = msg;
    countTimer = window.setTimeout(setCount, 1600);
  }

  async function reload() {
    try {
      const data = await invoke<Payload>("get_ocr_result");
      currentText = data.text || "";
      currentLines = data.lines || [];
      textEl.textContent = currentText;
      resetChat();
      answerBox.hidden = true;
      setCount();
      if (data.image) {
        img.src = data.image;
        if (img.complete) scheduleLayout();
      }
    } catch (e) {
      countEl.textContent = t("readFailed");
      textEl.textContent = String(e);
    }
  }

  // ---------- 图片 + 透明文字层排版 ----------
  function buildTextLayer(k: number) {
    layer.textContent = "";
    lineSpans = [];
    const BASE = 64; // 固定字号先布局测量，再按盒子缩放
    const dims: { w: number; h: number }[] = [];
    const frag = document.createDocumentFragment();
    for (const l of currentLines) {
      const span = document.createElement("span");
      span.textContent = l.text;
      span.style.left = `${l.x * k}px`;
      span.style.top = `${l.y * k}px`;
      span.style.fontSize = `${BASE}px`;
      dims.push({ w: Math.max(l.w * k, 4), h: Math.max(l.h * k, 4) });
      frag.appendChild(span);
      lineSpans.push(span);
    }
    layer.appendChild(frag);
    // 第二遍：量出自然尺寸后缩放，让文字恰好填满该行的 OCR 包围盒
    lineSpans.forEach((span, i) => {
      const bw = dims[i].w || 1;
      const bh = dims[i].h || 1;
      const tw = span.offsetWidth || 1;
      const th = span.offsetHeight || 1;
      span.style.transform = `scale(${bw / tw}, ${bh / th})`;
    });
  }

  function layout() {
    layoutRaf = 0;
    if (root.hidden) return;
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    const aw = stage.clientWidth;
    const ah = stage.clientHeight;
    if (!nw || !nh || !aw || !ah) return;
    const k = Math.min(aw / nw, ah / nh);
    const rw = Math.max(1, Math.floor(nw * k));
    const rh = Math.max(1, Math.floor(nh * k));
    canvas.style.width = `${rw}px`;
    canvas.style.height = `${rh}px`;
    buildTextLayer(rw / nw);
  }

  function scheduleLayout() {
    if (layoutRaf) return;
    layoutRaf = requestAnimationFrame(layout);
  }

  img.addEventListener("load", scheduleLayout);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(scheduleLayout).observe(stage);
  }
  window.addEventListener("resize", scheduleLayout);

  // ---------- 选中文字 ----------
  /** 取当前选区文字：图片文字层按行裁剪并以换行连接；右侧文字直接用原生选区。 */
  function selectedText(): string {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
    const range = sel.getRangeAt(0);
    if (textEl.contains(range.commonAncestorContainer)) return sel.toString();
    const parts: string[] = [];
    for (const el of lineSpans) {
      if (!range.intersectsNode(el)) continue;
      const r = document.createRange();
      r.selectNodeContents(el);
      if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) {
        r.setStart(range.startContainer, range.startOffset);
      }
      if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) {
        r.setEnd(range.endContainer, range.endOffset);
      }
      const t = r.toString();
      if (t) parts.push(t);
    }
    return parts.join("\n");
  }

  async function copyWithStatus(text: string) {
    if (!text) return;
    try {
      await writeText(text);
      flashCount(t("copiedChars", { n: text.replace(/\s/g, "").length }));
    } catch {
      flashCount(t("copyFailedShort"));
    }
  }

  // 在图片上拖选文字后自动复制（与覆盖窗文字模式一致）
  layer.addEventListener("mouseup", () => {
    const t = selectedText();
    if (t) void copyWithStatus(t);
  });

  // ---------- 右键菜单 ----------
  let ctxText = "";
  const copySelBtn = ctx.querySelector<HTMLButtonElement>('[data-act="copy"]')!;
  const askSelBtn = ctx.querySelector<HTMLButtonElement>('[data-act="ask"]')!;

  function showCtx(x: number, y: number) {
    ctxText = selectedText();
    copySelBtn.disabled = !ctxText;
    askSelBtn.disabled = !ctxText;
    ctx.hidden = false;
    const w = ctx.offsetWidth;
    const h = ctx.offsetHeight;
    ctx.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
    ctx.style.top = `${Math.max(8, Math.min(y, window.innerHeight - h - 8))}px`;
  }

  function hideCtx() {
    if (!ctx.hidden) ctx.hidden = true;
  }

  for (const el of [layer, textEl] as HTMLElement[]) {
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showCtx(e.clientX, e.clientY);
    });
  }

  ctx.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-act]");
    if (!btn || btn.disabled) return;
    const act = btn.dataset.act;
    hideCtx();
    if (act === "copy" && ctxText) void copyWithStatus(ctxText);
    else if (act === "copy-all") void copyWithStatus(currentText);
    else if (act === "ask" && ctxText) void startAsk(ctxText, t("aiAskSelection"));
  });

  document.addEventListener("mousedown", (e) => {
    if (!ctx.hidden && !ctx.contains(e.target as Node)) hideCtx();
  });
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && !ctx.hidden) {
        // 菜单开着时 Esc 只关菜单，不关结果视图（与窗口级 Esc 监听同目标，需立即停止）
        e.preventDefault();
        e.stopImmediatePropagation();
        hideCtx();
      }
    },
    true,
  );

  // ---------- 复制 / AI 对话 ----------
  function setAiBusy(b: boolean) {
    aiBusy = b;
    aiBtn.disabled = b;
    aiInput.disabled = b || chat.length === 0;
    aiSend.disabled = b || chat.length === 0;
    copyAnswerBtn.disabled = b || !lastAnswer;
  }

  function appendMsg(
    role: "user" | "assistant",
    text: string,
    kind?: "loading" | "error",
  ): HTMLDivElement {
    const msg = document.createElement("div");
    msg.className = `result-ai-msg ${role}${kind ? ` ${kind}` : ""}`;
    const bubble = document.createElement("div");
    bubble.className = "result-ai-bubble";
    bubble.textContent = text;
    msg.appendChild(bubble);
    answerBody.appendChild(msg);
    answerBody.scrollTop = answerBody.scrollHeight;
    return msg;
  }

  function autoGrowAiInput() {
    aiInput.style.height = "auto";
    // border-box 下 scrollHeight 不含上下边框，补 2px 才不会出现细滚动条。
    aiInput.style.height = `${Math.min(aiInput.scrollHeight + 2, 88)}px`;
  }

  function resetChat() {
    chatGen++;
    chat = [];
    lastAnswer = "";
    aiBusy = false;
    answerBody.textContent = "";
    aiInput.value = "";
    aiInput.style.height = "auto";
    setAiBusy(false);
  }

  /** 新一轮提问：把整段识别文字（或选中文字）作为首条消息，随后可继续追问。 */
  async function startAsk(input: string, label: string) {
    if (!input || aiBusy) return;
    resetChat();
    const gen = chatGen;
    answerBox.hidden = false;
    appendMsg("user", label);
    chat.push({ role: "user", content: input });
    setAiBusy(true);
    const loading = appendMsg("assistant", t("aiThinking"), "loading");
    try {
      const answer = await invoke<string>("llm_chat_messages", { messages: chat });
      loading.remove();
      if (gen !== chatGen) return;
      chat.push({ role: "assistant", content: answer });
      lastAnswer = answer;
      appendMsg("assistant", answer);
    } catch (e) {
      loading.remove();
      if (gen !== chatGen) return;
      chat.pop();
      appendMsg("assistant", t("aiRequestFailed", { err: e }), "error");
    } finally {
      if (gen === chatGen) setAiBusy(false);
    }
  }

  async function sendFollowup() {
    if (aiBusy) return;
    const text = aiInput.value.trim();
    if (!text || chat.length === 0) return;
    const gen = chatGen;
    aiInput.value = "";
    autoGrowAiInput();
    appendMsg("user", text);
    chat.push({ role: "user", content: text });
    setAiBusy(true);
    const loading = appendMsg("assistant", t("aiThinking"), "loading");
    try {
      const answer = await invoke<string>("llm_chat_messages", { messages: chat });
      loading.remove();
      if (gen !== chatGen) return;
      chat.push({ role: "assistant", content: answer });
      lastAnswer = answer;
      appendMsg("assistant", answer);
    } catch (e) {
      loading.remove();
      if (gen !== chatGen) return;
      chat.pop();
      appendMsg("assistant", t("aiRequestFailed", { err: e }), "error");
    } finally {
      if (gen === chatGen) {
        setAiBusy(false);
        aiInput.focus();
      }
    }
  }

  aiForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void sendFollowup();
  });
  aiInput.addEventListener("input", autoGrowAiInput);
  aiInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      void sendFollowup();
    } else if (e.key === "Escape") {
      // 输入框里按 Esc 只退出输入，不把整个结果视图切走。
      e.stopPropagation();
      aiInput.blur();
    }
  });

  copyBtn.addEventListener("click", () => void copyWithStatus(currentText));
  copyAnswerBtn.addEventListener("click", () => void copyWithStatus(lastAnswer));
  aiBtn.addEventListener("click", () => void startAsk(currentText, t("aiAskAll")));
  setAiBusy(false);

  return {
    reload,
    onShow: scheduleLayout,
  };
}
