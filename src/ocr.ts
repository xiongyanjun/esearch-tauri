// 前端离线 OCR：复用 esearch-ocr + onnxruntime-web，在 WebView 内运行。
// 这正是原 eSearch 的做法（esearch-ocr 官方支持浏览器/wasm），因此 OCR 无需用 Rust 重写。
// 用 /webgpu 入口以启用 WebGPU 执行后端（本机 WebView2 支持 navigator.gpu，可大幅加速推理）。
import * as ort from "onnxruntime-web/webgpu";
import * as esocr from "esearch-ocr";

// 本机 WebView2 里 SharedArrayBuffer 不可用（crossOriginIsolated=false），故 wasm 线程池用不上，
// 只能靠 WebGPU 后端加速；未支持的算子会回退到 wasm（单线程）。
ort.env.wasm.numThreads = 1;

const MODEL_DIR = "/models/ppocr";

let runnerPromise: Promise<Awaited<ReturnType<typeof esocr.init>>> | null = null;

/** OCR 进度回调：phase=det（检测文字框）或 rec（逐行识别，cur/total）。 */
type OcrProgress = (phase: "det" | "rec", cur: number, total: number) => void;
let progressCb: OcrProgress | null = null;
export function setOcrProgress(cb: OcrProgress | null) {
  progressCb = cb;
}

async function fetchBin(url: string): Promise<Uint8Array> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`加载模型失败 ${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

/** 懒加载并缓存 OCR runner（首次调用会下载并初始化模型）。 */
export function getRunner() {
  if (!runnerPromise) {
    runnerPromise = (async () => {
      const [det, rec, dic] = await Promise.all([
        fetchBin(`${MODEL_DIR}/ppocr6_small_det.onnx`),
        fetchBin(`${MODEL_DIR}/ppocr6_small_rec.onnx`),
        fetch(`${MODEL_DIR}/dic.txt`).then((r) => r.text()),
      ]);
      const initOnce = (eps: string[]) =>
        esocr.init({
          det: {
            input: det,
            ratio: 0.75,
            on: () => progressCb?.("det", 1, 1),
          },
          rec: {
            input: rec,
            decodeDic: dic,
            on: (index: number, _r: unknown, total: number) =>
              progressCb?.("rec", index + 1, total),
          },
          // onnxruntime-web 与 onnxruntime-common 运行时兼容，类型上做一次桥接。
          // ⚠️ esearch-ocr 的 `ort` 参数按 onnxruntime-common 的类型声明，而我们实际传入
          // onnxruntime-web（版本各自独立升级），两者类型签名可能对不上，所以这里必须断言。
          // 升级任一方后若运行时报错，先检查这两个包的版本是否兼容。
          // biome-ignore lint/suspicious/noExplicitAny: 桥接 onnxruntime-web 与 esearch-ocr 依赖的 onnxruntime-common
          ort: ort as any,
          // 优先 WebGPU，回退 wasm（不支持的操作会自动落到 CPU/wasm）。
          // `ortOption` 在 esearch-ocr 里同样只声明了 onnxruntime-common 的 SessionOptions，
          // 与上面 `ort` 是同一类版本漂移风险：升级 ort 后若 executionProviders 不生效，
          // 检查这里的选项名是否随版本改名。
          // biome-ignore lint/suspicious/noExplicitAny: 同上，SessionOptions 跨包类型不一致
          ortOption: { executionProviders: eps } as any,
        });
      try {
        return await initOnce(["webgpu", "wasm"]);
      } catch (e) {
        console.warn("[ocr] webgpu 初始化失败，回退 wasm：", e);
        return await initOnce(["wasm"]);
      }
    })();
  }
  return runnerPromise;
}

type OcrLine = {
  text: string;
  /** 相对传入图像的像素包围盒（原图物理像素坐标） */
  box: { x: number; y: number; w: number; h: number };
};

/** 对图片运行 OCR，返回带位置（逐行文本 + 包围盒）的结果，用于在截图上叠文字层。 */
export async function ocrLines(
  src: HTMLImageElement | HTMLCanvasElement,
): Promise<OcrLine[]> {
  const runner = await getRunner();
  const res = await runner.ocr(src);
  // 用逐行结果 res.src（每项=一个文本行，box 紧贴该行），而不是 parragraphs——
  // parragraphs 会把多行合并成一个高盒，叠层时字号/位置全错，无法与字符对齐。
  const items =
    res.src && res.src.length
      ? res.src
      : (res.columns ?? []).flatMap((c) => c.src);
  const out: OcrLine[] = [];
  for (const it of items) {
    const text = (it.text || "").trim();
    if (!text) continue;
    const box = it.box as [
      [number, number],
      [number, number],
      [number, number],
      [number, number],
    ];
    const xs = box.map((p) => p[0]);
    const ys = box.map((p) => p[1]);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const w = Math.max(...xs) - x;
    const h = Math.max(...ys) - y;
    if (w > 0 && h > 0) out.push({ text, box: { x, y, w, h } });
  }
  return out;
}
