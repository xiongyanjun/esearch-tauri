// 共享的 AI 对话状态机：覆盖窗的「AI 识图」面板与主窗结果视图的「AI 对话」共用。
// 负责：对话历史、忙碌/代次管理、消息气泡渲染、输入框自适应高度、追问请求与失败回滚。
// 两处只有外观（类名）和首轮请求方式不同，由创建时的选项注入。
import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";

export type AiContent = string | Array<Record<string, unknown>>;
export type AiMessage = { role: "user" | "assistant"; content: AiContent };

export type AiChatOptions = {
  /** 消息列表容器 */
  body: HTMLElement;
  /** 追问输入框 */
  input: HTMLTextAreaElement;
  /** 输入框所在表单（提交即发送） */
  form: HTMLFormElement;
  /** 发送按钮（忙碌或没有上下文时禁用） */
  sendButton: HTMLButtonElement;
  /** 消息节点类名，如 "ai-msg" / "result-ai-msg" */
  msgClass: string;
  /** 气泡节点类名，如 "ai-bubble" / "result-ai-bubble" */
  bubbleClass: string;
  /** 输入框自动长高的上限（px） */
  maxInputHeight: number;
  /** 最新回答变化（复制按钮的可用性等）；reset 时传 null */
  onAnswer?: (answer: string | null) => void;
  /** 忙碌状态变化（额外的按钮禁用等） */
  onBusy?: (busy: boolean) => void;
  /** 气泡/输入框尺寸变化后调用（如让浮动面板重新定位） */
  onChange?: () => void;
  /** 输入框里按 Esc（各场景处理不同：收起面板 / 退出输入） */
  onEscape?: (e: KeyboardEvent) => void;
};

export type AiFirstTurn = {
  /** 用户气泡里显示的文案（识图时是「已发送截图」这类提示） */
  label: string;
  /** 首轮请求；参数是当前历史（包含下面推入的用户消息） */
  request: (history: AiMessage[]) => Promise<string>;
  /**
   * 首条用户消息的内容。不传则历史里不放用户消息，
   * 由 `buildHistory` 在拿到回答后自行组装（识图场景：历史里要放实际提示词 + 截图）。
   */
  content?: AiContent;
  /** 覆盖首轮结束后的历史（默认：用户 content + assistant 回答） */
  buildHistory?: (answer: string) => AiMessage[];
  /** 等待气泡的文案，默认「思考中」 */
  loadingText?: string;
};

export type AiChat = {
  /** 清空对话并让旧请求的回包失效 */
  reset: () => void;
  /** 输入框随内容长高 */
  autoGrow: () => void;
  /** 发起首轮提问（内部会先 reset） */
  ask: (turn: AiFirstTurn) => Promise<void>;
  /** 用输入框内容继续追问 */
  followup: () => Promise<void>;
  isBusy: () => boolean;
  hasHistory: () => boolean;
};

export function createAiChat(opts: AiChatOptions): AiChat {
  let history: AiMessage[] = [];
  let busy = false;
  /** 对话代次：reset 后旧请求的回包直接丢弃。 */
  let generation = 0;

  function sync() {
    const canSend = !busy && history.length > 0;
    opts.input.disabled = !canSend;
    opts.sendButton.disabled = !canSend;
    opts.onBusy?.(busy);
  }

  function append(
    role: "user" | "assistant",
    text: string,
    kind?: "loading" | "error",
  ): HTMLDivElement {
    const msg = document.createElement("div");
    msg.className = `${opts.msgClass} ${role}${kind ? ` ${kind}` : ""}`;
    const bubble = document.createElement("div");
    bubble.className = opts.bubbleClass;
    bubble.textContent = text;
    msg.appendChild(bubble);
    opts.body.appendChild(msg);
    opts.body.scrollTop = opts.body.scrollHeight;
    opts.onChange?.();
    return msg;
  }

  function setAnswer(answer: string | null) {
    opts.onAnswer?.(answer);
  }

  function reset() {
    generation++;
    history = [];
    busy = false;
    opts.body.textContent = "";
    opts.input.value = "";
    opts.input.style.height = "auto";
    setAnswer(null);
    sync();
    opts.onChange?.();
  }

  function autoGrow() {
    opts.input.style.height = "auto";
    // border-box 下 scrollHeight 不含上下边框，补 2px 才不会出现细滚动条。
    opts.input.style.height = `${Math.min(opts.input.scrollHeight + 2, opts.maxInputHeight)}px`;
    opts.onChange?.();
  }

  async function ask(turn: AiFirstTurn) {
    if (busy) return;
    reset();
    const gen = generation;
    append("user", turn.label);
    if (turn.content !== undefined) {
      history.push({ role: "user", content: turn.content });
    }
    busy = true;
    sync();
    const loading = append("assistant", turn.loadingText ?? t("aiThinking"), "loading");
    try {
      const answer = await turn.request(history);
      loading.remove();
      if (gen !== generation) return;
      history = turn.buildHistory
        ? turn.buildHistory(answer)
        : [...history, { role: "assistant", content: answer }];
      setAnswer(answer);
      append("assistant", answer);
    } catch (e) {
      loading.remove();
      if (gen !== generation) return;
      if (turn.content !== undefined) history.pop();
      append("assistant", t("aiFailed", { err: e }), "error");
    } finally {
      if (gen === generation) {
        busy = false;
        sync();
        opts.onChange?.();
      }
    }
  }

  async function followup() {
    if (busy) return;
    const text = opts.input.value.trim();
    if (!text || history.length === 0) return;
    const gen = generation;
    opts.input.value = "";
    autoGrow();
    append("user", text);
    history.push({ role: "user", content: text });
    busy = true;
    sync();
    const loading = append("assistant", t("aiThinking"), "loading");
    try {
      const answer = await invoke<string>("llm_chat_messages", { messages: history });
      loading.remove();
      if (gen !== generation) return;
      history.push({ role: "assistant", content: answer });
      setAnswer(answer);
      append("assistant", answer);
    } catch (e) {
      loading.remove();
      if (gen !== generation) return;
      // 失败的一轮不留在历史里，避免下次追问带着一条没有回答的用户消息。
      history.pop();
      append("assistant", t("aiRequestFailed", { err: e }), "error");
    } finally {
      if (gen === generation) {
        busy = false;
        sync();
        opts.input.focus();
        opts.onChange?.();
      }
    }
  }

  opts.form.addEventListener("submit", (e) => {
    e.preventDefault();
    void followup();
  });
  opts.input.addEventListener("input", autoGrow);
  opts.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      void followup();
    } else if (e.key === "Escape") {
      opts.onEscape?.(e);
    }
  });

  // 初始状态：没有上下文，不能追问。
  sync();

  return {
    reset,
    autoGrow,
    ask,
    followup,
    isBusy: () => busy,
    hasHistory: () => history.length > 0,
  };
}
