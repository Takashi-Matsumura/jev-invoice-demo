/**
 * PDF をページごとに画像化し、ローカルの vision 対応 LLM（llama-server）で文字起こしする。
 * 同じ LLM に、書き起こしの読み落としの見直しと、重要な項目が画像のどこに書かれているかも答えさせる。
 * 画像は PC の外に出ない。
 */

import * as mupdf from "mupdf";
import {
  LOCATE_PROMPT,
  parseFieldBoxes,
  parseRefinedBox,
  refinePrompt,
  refineRegion,
  type FieldBox,
  type Region,
} from "./field-boxes";
import { isRepeatingTranscript, pickMissedLines, REVIEW_PROMPT } from "./ocr-review";

const RENDER_SCALE = 2; // 約 144 DPI。OCR に足りる細かさで、画像が大きくなりすぎない
const PREVIEW_SCALE = 3; // 約 216 DPI。画面で拡大して、細かい文字を目で確かめられる細かさ
const PREVIEW_JPEG_QUALITY = 70;
const OCR_TIMEOUT_MS = 180_000;
const OCR_MAX_TOKENS = 4096;
const REVIEW_TIMEOUT_MS = 90_000;
const REVIEW_MAX_TOKENS = 1024;
const LOCATE_TIMEOUT_MS = 90_000;
const LOCATE_MAX_TOKENS = 2048;
const REFINE_TIMEOUT_MS = 30_000;
const REFINE_MAX_TOKENS = 64;
/** 見直し用に切り出す画像の長い辺。細かく描くほど正確になるが、LLM が読む量も増える */
const REFINE_LONG_EDGE_PX = 1024;
/** 切り出しを描く倍率の上限（約 432 DPI）。小さな範囲を描きすぎないため */
const REFINE_MAX_SCALE = 6;

const OCR_PROMPT =
  "この画像に写っている文字を、レイアウトの上から下・左から右の順序通りに、省略せず正確に書き起こしてください。" +
  "説明文や前置き・後書き、Markdown装飾は一切付けず、書き起こしたテキストのみを出力してください。" +
  "文字が全く無い画像の場合は空文字を返してください。";

export type RenderedPage = {
  /** OCR に渡す PNG（base64） */
  png: string;
  /** 画面表示用の JPEG（data URL）。拡大して見るので、OCR 用より細かい */
  preview: string;
};

export type OpenedPdf = {
  pageCount: number;
  renderPage(index: number): RenderedPage;
  /** ページの一部だけを、長い辺が REFINE_LONG_EDGE_PX ほどになる細かさで描いた PNG（base64） */
  renderRegion(index: number, region: Region): string;
  /** ページの幅 ÷ 高さ */
  aspectRatio(index: number): number;
  close(): void;
};

/** PDF として開けなければ例外を投げる。 */
export function openPdf(bytes: Uint8Array): OpenedPdf {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  if (doc.needsPassword()) {
    doc.destroy();
    throw new Error("パスワード付きの PDF は扱えません");
  }

  return {
    pageCount: doc.countPages(),
    renderPage(index) {
      const page = doc.loadPage(index);
      const render = (scale: number) =>
        page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false);
      try {
        const forOcr = render(RENDER_SCALE);
        const png = Buffer.from(forOcr.asPNG()).toString("base64");
        forOcr.destroy();

        const forPreview = render(PREVIEW_SCALE);
        const jpeg = Buffer.from(forPreview.asJPEG(PREVIEW_JPEG_QUALITY)).toString("base64");
        forPreview.destroy();

        return { png, preview: `data:image/jpeg;base64,${jpeg}` };
      } finally {
        page.destroy();
      }
    },
    renderRegion(index, region) {
      const page = doc.loadPage(index);
      try {
        const [x0, y0, x1, y1] = page.getBounds();
        const width = (x1 - x0) * region.width;
        const height = (y1 - y0) * region.height;
        const scale = Math.min(REFINE_MAX_SCALE, REFINE_LONG_EDGE_PX / Math.max(width, height));
        const left = (x0 + (x1 - x0) * region.x) * scale;
        const top = (y0 + (y1 - y0) * region.y) * scale;
        const pixmap = new mupdf.Pixmap(
          mupdf.ColorSpace.DeviceRGB,
          [left, top, left + width * scale, top + height * scale].map(Math.round) as mupdf.Rect,
          false,
        );
        try {
          pixmap.clear(255);
          const device = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pixmap);
          page.run(device, mupdf.Matrix.identity);
          device.close();
          device.destroy();
          return Buffer.from(pixmap.asPNG()).toString("base64");
        } finally {
          pixmap.destroy();
        }
      } finally {
        page.destroy();
      }
    },
    aspectRatio(index) {
      const page = doc.loadPage(index);
      try {
        const [x0, y0, x1, y1] = page.getBounds();
        return (x1 - x0) / (y1 - y0);
      } finally {
        page.destroy();
      }
    },
    close() {
      doc.destroy();
    },
  };
}

type ChatMessage = { role: "user" | "assistant"; content: unknown };

const ocrRequest = (base64Png: string): ChatMessage => ({
  role: "user",
  content: [
    { type: "text", text: OCR_PROMPT },
    { type: "image_url", image_url: { url: `data:image/png;base64,${base64Png}` } },
  ],
});

export async function ocrImage(base64Png: string, signal?: AbortSignal): Promise<string> {
  return chat([ocrRequest(base64Png)], OCR_MAX_TOKENS, OCR_TIMEOUT_MS, signal);
}

/**
 * 書き起こしから漏れている行を答えさせる。ocrText は同じ画像の書き起こし。
 *
 * OCR の続きの会話として尋ねる。llama-server に残っている OCR のときのキャッシュが効き、
 * 画像を読み直さずに済む。見直しができなくても仕分けは続けたいので、失敗は空配列にする。
 */
export async function findMissedLines(
  base64Png: string,
  ocrText: string,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    const answer = await chat(
      [
        ocrRequest(base64Png),
        { role: "assistant", content: ocrText },
        { role: "user", content: REVIEW_PROMPT },
      ],
      REVIEW_MAX_TOKENS,
      REVIEW_TIMEOUT_MS,
      signal,
      (partial) => isRepeatingTranscript(partial, ocrText),
    );
    return pickMissedLines(answer, ocrText);
  } catch (error) {
    if (signal?.aborted) throw error;
    return [];
  }
}

/**
 * 重要な項目が画像のどこに書かれているかを答えさせる。ocrText は同じ画像の OCR 結果。
 * 見直しと同じく OCR の続きの会話として尋ね、失敗は空配列にする。
 */
export async function locateFields(
  base64Png: string,
  ocrText: string,
  signal?: AbortSignal,
): Promise<FieldBox[]> {
  try {
    const answer = await chat(
      [
        ocrRequest(base64Png),
        { role: "assistant", content: ocrText },
        { role: "user", content: LOCATE_PROMPT },
      ],
      LOCATE_MAX_TOKENS,
      LOCATE_TIMEOUT_MS,
      signal,
    );
    return parseFieldBoxes(answer, ocrText);
  } catch (error) {
    if (signal?.aborted) throw error;
    return [];
  }
}

/**
 * 項目の枠を 1 つずつ置き直す。最初の答えの周りだけを細かく描き直した画像で、同じ文字の場所を尋ねる。
 * 置き直せなかった枠（見つからない、答えが読めない、失敗した）は、最初の答えのまま残す。
 */
export async function refineFieldBoxes(
  pdf: OpenedPdf,
  index: number,
  boxes: FieldBox[],
  signal?: AbortSignal,
): Promise<FieldBox[]> {
  const aspect = pdf.aspectRatio(index);
  const refined: FieldBox[] = [];
  for (const box of boxes) {
    const region = refineRegion(box);
    try {
      const png = pdf.renderRegion(index, region);
      const answer = await chat(
        [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
              { type: "text", text: refinePrompt(box.text) },
            ],
          },
        ],
        REFINE_MAX_TOKENS,
        REFINE_TIMEOUT_MS,
        signal,
      );
      const placed = parseRefinedBox(answer, region, aspect);
      refined.push(placed ? { ...box, ...placed } : box);
    } catch (error) {
      if (signal?.aborted) throw error;
      refined.push(box);
    }
  }
  return refined;
}

/**
 * shouldStop を渡すと、答えを少しずつ受け取り、shouldStop が true を返した時点で生成を打ち切る。
 * 打ち切ったときは、そこまでの答えを返す。
 */
async function chat(
  messages: ChatMessage[],
  maxTokens: number,
  timeoutMs: number,
  signal?: AbortSignal,
  shouldStop?: (partial: string) => boolean,
): Promise<string> {
  const baseUrl = process.env.LLAMA_VLM_BASE_URL ?? "http://localhost:8084";
  const model = process.env.LLAMA_VLM_MODEL ?? "default";

  const stop = new AbortController();
  const signals = [stop.signal, AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);

  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: maxTokens,
      messages,
      stream: shouldStop !== undefined,
    }),
    signal: AbortSignal.any(signals),
  });

  if (!res.ok) {
    throw new Error(`OCR 用の LLM サーバがエラーを返しました (${res.status})`);
  }

  if (!shouldStop) {
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === "string" ? content.trim() : "";
  }

  let content = "";
  for await (const delta of readDeltas(res)) {
    content += delta;
    if (shouldStop(content)) {
      // 接続を切ると、llama-server は生成をやめる
      stop.abort();
      break;
    }
  }
  return content.trim();
}

/** stream: true の応答（Server-Sent Events）から、答えの断片を順に取り出す。 */
async function* readDeltas(res: Response): AsyncGenerator<string> {
  if (!res.body) return;
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice("data: ".length).trim();
        if (data === "[DONE]") return;
        const delta = JSON.parse(data)?.choices?.[0]?.delta?.content;
        if (typeof delta === "string") yield delta;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
