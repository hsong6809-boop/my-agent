import type { Message, Part, StepPart, TokenUsage } from "./types";

/**
 * 会话级运行指标的纯计算层。
 *
 * 引擎只在「一次 LLM 请求结束」时把 usage 写进 `message.info.tokens`
 * （每步一条 step-finish，消息级 tokens 是各步累加），所以流式期间
 * `tokens` 会滞后。这里用已流出的正文字符粗估在飞那一步的输出量，
 * 回合结束时真实 usage 一到就覆盖掉估算值。
 */

/** 累计窗口小于这个值算出来的速度是噪音 */
const MIN_SPEED_WINDOW_MS = 400;
/** 非 CJK 字符的粗估密度：约 4 字符 1 token */
const CHARS_PER_TOKEN = 4;

export interface UsageTotals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface ContextWindow {
  /** 最近一次请求送进模型的提示词大小（input + cache.read + cache.write） */
  used: number;
  limit: number;
  ratio: number | null;
}

export interface SessionMetrics {
  /** 有任何可显示的数据（真实 usage 或流式估算） */
  hasUsage: boolean;
  totals: UsageTotals;
  context: ContextWindow;
  /** 会话累计缓存命中率 = 累计 cache.read / 累计提示词 */
  cacheHit: number | null;
  /** 会话累计输出速度 = 累计 output / 累计耗时（tok/s） */
  speed: number | null;
  /** 累计耗时（毫秒），正在跑的那条算到 now */
  elapsedMs: number;
  /** 有助手消息还在跑（没有 time.completed） */
  streaming: boolean;
  /** output 里含按流出字符估算的部分，回合结束后会被真实 usage 校正 */
  live: boolean;
}

export function formatTokens(n: number): string {
  const value = count(n);
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(Math.round(value));
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function partText(part: Part): string {
  if (part.type === "text" || part.type === "reasoning") {
    const text = (part as { text?: unknown }).text;
    return typeof text === "string" ? text : "";
  }
  return "";
}

/** CJK / 假名 / 谚文按 1 字 1 token，其余按 4 字符 1 token 粗估 */
export function estimateTokens(text: string): number {
  let wide = 0;
  let narrow = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x2e80) wide += 1;
    else narrow += 1;
  }
  return wide + Math.ceil(narrow / CHARS_PER_TOKEN);
}

/** 一次请求的提示词大小（引擎把缓存读/写和新鲜输入分开报） */
export function promptTokens(tokens?: TokenUsage | null): number {
  if (!tokens) return 0;
  return count(tokens.input) + count(tokens.cache?.read) + count(tokens.cache?.write);
}

/** 最近一个 step-finish 的提示词：单步请求的真实上下文大小 */
function lastStepPrompt(parts: Part[]): number {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    // UnknownPart 的 type 是 string，联合类型窄化不了，显式取 StepPart
    if (part.type === "step-finish") return promptTokens((part as StepPart).tokens);
  }
  return 0;
}

/** 最后一段 step-finish 之后的正文/思考还没进 usage，按流出字符粗估输出 */
function liveOutputEstimate(parts: Part[]): number {
  let tail = "";
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (part.type === "step-finish") break;
    tail += partText(part);
  }
  return estimateTokens(tail);
}

export interface SessionMetricsOptions {
  /** 当前时间，正在跑的消息用它算耗时，纯函数不自己取系统时间 */
  now: number;
  /** 模型上下文窗口（provider 的 limit.context） */
  contextLimit?: number;
}

export function sessionMetrics(
  messages: Message[],
  options: SessionMetricsOptions,
): SessionMetrics {
  const totals: UsageTotals = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
  };
  let contextUsed = 0;
  let elapsedMs = 0;
  let streaming = false;
  let live = false;
  let reported = false;

  for (const message of messages) {
    const info = message.info;
    if (info.role !== "assistant") continue;

    const tokens = info.tokens;
    const created = count(info.time?.created);
    const completed = typeof info.time?.completed === "number" ? info.time.completed : null;
    const inFlight = completed === null;
    if (inFlight) streaming = true;

    const endedAt = inFlight ? Math.max(options.now, created) : Math.max(completed, created);
    elapsedMs += Math.max(0, endedAt - created);

    totals.cost += count(info.cost);
    totals.input += count(tokens?.input);
    totals.reasoning += count(tokens?.reasoning);
    totals.cacheRead += count(tokens?.cache?.read);
    totals.cacheWrite += count(tokens?.cache?.write);

    // 上下文占量取最近一次请求：优先 step-finish（每步独立），
    // 否则退回消息级 usage（消息级 tokens 是各步累加，单步时才等价）
    const prompt = lastStepPrompt(message.parts) || promptTokens(tokens);
    if (prompt > 0) contextUsed = prompt;
    if (tokens) reported = true;

    let messageOutput = count(tokens?.output);
    if (inFlight) {
      // tokens 只覆盖已收尾的步，正在流的这一步还没上报，补上尾部估算
      const estimate = liveOutputEstimate(message.parts);
      if (estimate > 0) {
        messageOutput += estimate;
        live = true;
      }
    }
    totals.output += messageOutput;
  }

  const promptTotal = totals.input + totals.cacheRead + totals.cacheWrite;

  return {
    hasUsage: reported || live,
    totals,
    context: {
      used: contextUsed,
      limit: count(options.contextLimit),
      ratio:
        count(options.contextLimit) > 0 ? contextUsed / count(options.contextLimit) : null,
    },
    cacheHit: promptTotal > 0 ? totals.cacheRead / promptTotal : null,
    speed:
      elapsedMs >= MIN_SPEED_WINDOW_MS && totals.output > 0
        ? (totals.output / elapsedMs) * 1000
        : null,
    elapsedMs,
    streaming,
    live,
  };
}

/** 秒 → 3:05 / 1:02:03，用于速度旁边的“累计耗时”提示 */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
  if (minutes > 0) return `${minutes}:${String(rest).padStart(2, "0")}`;
  return `${rest}s`;
}
