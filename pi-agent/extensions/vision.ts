/**
 * vision 工具扩展 — 识别本地图片/视频或网络图片，返回文字描述。
 * 通过 OpenAI 兼容接口（/v1/chat/completions）调用视觉模型（llama.cpp / DashScope 兼容）。
 * 配置读取扩展目录下的 .env（DASHSCOPE_BASE_URL / DASHSCOPE_API_KEY / VISION_MODEL）。
 *
 * 架构（基于 KV cache 复用实测验证）：
 *  - 每次调用必须提供 path/url + question；工具内部判断图片是否变化：
 *    · 与上次相同 → 复用会话缓存，直接提问（命中 KV cache，prompt 恒定）
 *    · 已变化     → 预填充新图（[sys + user[媒体]] max_tokens=4，模型输出 <ready>）
 *                  再提问（[sys + user[媒体] + assistant[<ready>] + user[question]]）
 *  - 该机制对 Agent 完全不透明：Agent 只感知"每次传图+问题即可"。
 *  约束（实测）：媒体与问题必须分属不同 user 消息；assistant[<ready>] 必须原样
 *  复用预填充输出；system 提示词不可更改（否则前缀变化导致缓存 miss）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { readFileSync, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

// ---- 配置 ----

function loadDotEnv(file: string): Record<string, string> {
  const env: Record<string, string> = {};
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([\w.]+)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch { /* 无 .env 时用默认值 */ }
  return env;
}

const fileEnv = loadDotEnv(resolve(__dirname, ".env"));
const BASE_URL = (process.env.DASHSCOPE_BASE_URL || fileEnv.DASHSCOPE_BASE_URL).replace(/\/?$/, "/");
const API_KEY = process.env.DASHSCOPE_API_KEY || fileEnv.DASHSCOPE_API_KEY;
const MODEL = process.env.VISION_MODEL || fileEnv.VISION_MODEL;

// ---- 常量（不可随意修改，见文件头约束） ----

const READY_SYSTEM = "读取图片后只输出<ready>并等待用户提问，不要输出其他任何内容。";
const REQUEST_TIMEOUT_MS = 120_000;
const READY_MAX_TOKENS = 4;      // <ready> 恰好 4 token，实测 20/20 稳定
const ANSWER_MAX_TOKENS = 1024;

// ---- 媒体解析 ----

interface Media {
  kind: "image" | "video" | "url";
  url?: string;
  data?: string;
  format?: string;
}

function resolveMedia(source: string, isUrl: boolean): Media {
  if (isUrl) return { kind: "url", url: source };
  const resolved = resolve(source);
  if (!existsSync(resolved)) throw new Error(`文件不存在: ${resolved}`);
  const ext = resolve(source).split(".").pop()?.toLowerCase() ?? "";
  const mimeMap: Record<string, string> = { jpg: "jpeg", jpeg: "jpeg", png: "png", gif: "gif", webp: "webp", bmp: "bmp" };
  if (mimeMap[ext]) {
    return { kind: "image", url: `data:image/${mimeMap[ext]};base64,${readFileSync(resolved).toString("base64")}` };
  }
  const videoFormats: Record<string, string> = { mp4: "mp4", m4v: "mp4", mov: "mp4", ogv: "ogg", ogg: "ogg", webm: "webm" };
  if (videoFormats[ext]) {
    return { kind: "video", data: readFileSync(resolved).toString("base64"), format: videoFormats[ext] };
  }
  throw new Error(`不支持的文件类型 .${ext}：支持图片 jpg/jpeg/png/gif/webp/bmp，视频 mp4/m4v/mov/ogg/ogv/webm`);
}

/** 媒体标识：用于判断图片是否变化（文件=路径+大小+修改时间，URL=原文） */
function mediaKey(source: string, isUrl: boolean): string {
  if (isUrl) return `url:${source}`;
  const p = resolve(source);
  try {
    const st = statSync(p);
    return `file:${p}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `file:${p}`;
  }
}

// ---- 会话缓存（key = sessionId，会话结束清理） ----

interface VisionCache {
  key: string; // 媒体标识，用于判断图片是否变化
  media: Media;
  ready: string; // 预填充输出，追问时原样复用
}
const mediaCache = new Map<string, VisionCache>();

// ---- OpenAI 兼容调用 ----

async function callVision(messages: any[], maxTokens: number, signal?: AbortSignal): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  signal?.addEventListener("abort", () => controller.abort());
  try {
    const res = await fetch(BASE_URL + "chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages, stream: false, max_tokens: maxTokens }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const text = (await res.json())?.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) throw new Error("（模型未返回内容）");
    return text;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", () => controller.abort());
  }
}

/** 媒体消息：必须保持结构恒定（预填充与追问完全一致才能命中缓存） */
function mediaMessage(media: Media): any[] {
  return media.kind === "video"
    ? [{ type: "input_video", input_video: { data: media.data, format: media.format } }]
    : [{ type: "image_url", image_url: { url: media.url } }];
}

/** 预填充：媒体进入 KV cache，模型只输出 <ready> */
function prefill(media: Media, signal?: AbortSignal): Promise<string> {
  return callVision([
    { role: "system", content: READY_SYSTEM },
    { role: "user", content: mediaMessage(media) },
  ], READY_MAX_TOKENS, signal);
}

/** 提问：复用 ready 前缀，命中缓存 */
function ask(media: Media, ready: string, question: string, signal?: AbortSignal): Promise<string> {
  return callVision([
    { role: "system", content: READY_SYSTEM },
    { role: "user", content: mediaMessage(media) },
    { role: "assistant", content: ready },
    { role: "user", content: question },
  ], ANSWER_MAX_TOKENS, signal);
}

// ---- 工具注册 ----

export default function visionExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "vision",
    label: "Vision",
    description: "识别图片或视频内容",
    promptSnippet: "vision: 识别图片/视频",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "本地图片或视频路径（与 url 二选一，必填其一）" })),
      url: Type.Optional(Type.String({ description: "网络图片 URL（与 path 二选一，必填其一）" })),
      question: Type.String({ description: "关于图片内容的提示词（必填）" }),
    }),

    renderCall(args: any, theme: any, _context: any) {
      const q = String(args.question ?? "").trim();
      const qText = q.length > 60 ? q.slice(0, 57) + "..." : q;
      let text = theme.fg("toolTitle", theme.bold("vision "));
      text += args.path
        ? theme.fg("accent", args.path)
        : theme.fg("accent", String(args.url ?? ""));
      if (qText) text += theme.fg("dim", ` "${qText}"`);
      return new Text(text, 0, 0);
    },

    renderResult(result: any, { isPartial, expanded }: any, theme: any, _context: any) {
      if (isPartial) return new Text(theme.fg("warning", "识别中..."), 0, 0);
      const content = result.content?.[0];
      const full = content?.type === "text" ? String(content.text) : "";
      const lines = full.split("\n");
      if (!expanded) {
        const first = (lines[0] ?? "").trim();
        const snippet = first.length > 80 ? first.slice(0, 77) + "..." : first;
        return new Text(theme.fg("dim", `${lines.length} 行`) + (snippet ? " " + theme.fg("muted", snippet) : ""), 0, 0);
      }
      const shown = lines.slice(0, 20);
      let out = shown.join("\n");
      if (lines.length > 20) out += "\n" + theme.fg("muted", `... ${lines.length - 20} more lines`);
      return new Text(out, 0, 0);
    },

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId() ?? "default";

      if (!params.path && !params.url) throw new Error("需要提供 path（本地图片路径）或 url（网络图片 URL）");
      if (!params.question || !params.question.trim()) throw new Error("需要提供 question（关于图片内容的提示词）");
      const source = params.path ?? params.url!;
      const isUrl = !!params.url;
      const key = mediaKey(source, isUrl);

      const cache = mediaCache.get(sessionId);
      // 图片未变：复用缓存的预填充结果，直接提问（命中 KV cache）
      if (cache && cache.key === key) {
        const result = await ask(cache.media, cache.ready, params.question, signal);
        return { content: [{ type: "text", text: result }], details: {} };
      }

      // 图片变化（或首次）：预填充新图 → 提问 → 更新缓存
      const media = resolveMedia(source, isUrl);
      const ready = await prefill(media, signal);
      const result = await ask(media, ready, params.question, signal);
      mediaCache.set(sessionId, { key, media, ready });
      return { content: [{ type: "text", text: result }], details: {} };
    },
  });

  // 会话结束：清理缓存，释放 base64 内存
  pi.on("session_shutdown", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    if (id) mediaCache.delete(id);
  });
}
