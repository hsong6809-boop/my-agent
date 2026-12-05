import type { Message, Part, ToolPart } from "./types";

/**
 * 一回合内模型/引擎真正在做的事。原来整回合只有「busy / idle」两态，
 * 界面把生成工具参数、执行工具、等待审批全叫「思考中」，用户没法判断卡在哪。
 * 这里按最后一条助手消息里最新的活动 part 推导出具体阶段。
 */
export type ActivityKind =
  /** 已提交，引擎还没吐出任何 part */
  | "starting"
  /** reasoning 正在流 */
  | "thinking"
  /** 正文正在流 */
  | "writing"
  /** 工具调用已建但参数还在生成（input 为空） */
  | "tool-input"
  /** 工具调用已成型，排队等执行 */
  | "tool-queued"
  /** 工具正在执行 */
  | "tool-run"
  /** 等用户答复权限请求 */
  | "approval"
  /** 已请求终止，等引擎真正停下 */
  | "stopping";

export interface Activity {
  kind: ActivityKind;
  /** 本阶段自己的起点：计时只算这一阶段，不累计整轮 */
  since: number;
  /** 本轮整体起点，仅用于在旁边标一个「本轮」总时长 */
  turnStartedAt: number;
  /** tool-* 阶段的工具名（引擎原始名） */
  tool?: string;
  /** 思考中的实时预览（尾部一行） */
  preview?: string;
  /** 本轮最近一次收到引擎事件的时间，用来判断「多久没有动静」 */
  lastEventAt?: number;
}

const TOOL_LABEL: Record<string, string> = {
  bash: "命令",
  shell: "命令",
  read: "读文件",
  read_multiple_files: "读文件",
  edit: "编辑文件",
  write: "写文件",
  patch: "应用改动",
  apply_patch: "应用改动",
  grep: "搜索代码",
  glob: "匹配文件",
  list: "列目录",
  find: "查找文件",
  webfetch: "抓取网页",
  fetch: "抓取网页",
  todowrite: "更新待办",
  task: "子任务",
  question: "提问",
};

export function toolLabel(tool?: string): string {
  if (!tool) return "工具";
  return TOOL_LABEL[tool] ?? tool;
}

/** 取尾部一行，作为思考过程的实时预览 */
function tailPreview(text: string, max = 88): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `…${flat.slice(-max)}`;
}

function partStart(part: Part, fallback: number): number {
  const time = (part as { time?: { start?: number; end?: number } }).time;
  if (typeof time?.start === "number") return time.start;
  if (part.type === "tool") {
    const start = (part as ToolPart).state?.time?.start;
    if (typeof start === "number") return start;
  }
  return fallback;
}

/** 这条消息里离现在最近的时间点，作为没有自带 start 的阶段起点 */
function lastKnownMoment(parts: Part[], fallback: number): number {
  let best = Number.NEGATIVE_INFINITY;
  for (const part of parts) {
    const time = (part as { time?: { start?: number; end?: number } }).time;
    if (typeof time?.start === "number") best = Math.max(best, time.start);
    if (typeof time?.end === "number") best = Math.max(best, time.end);
    if (part.type === "tool") {
      const toolTime = (part as ToolPart).state?.time;
      if (typeof toolTime?.start === "number") best = Math.max(best, toolTime.start);
      if (typeof toolTime?.end === "number") best = Math.max(best, toolTime.end);
    }
    if (part.type === "step-finish") {
      // step-finish 没有时间字段，靠前后 part 推断
    }
  }
  return Number.isFinite(best) ? best : fallback;
}

export interface DeriveActivityInput {
  messages: Message[];
  busy: boolean;
  /** 已发出终止请求的时间戳 */
  stoppingAt?: number | null;
  /** 该会话最早一条待审批请求的到达时间（0 表示没有） */
  approvalSince?: number;
  /** 该会话最近一次引擎事件时间 */
  lastEventAt?: number;
}

/** 返回 null 表示当前没有活动（idle） */
export function deriveActivity(input: DeriveActivityInput): Activity | null {
  if (!input.busy) return null;
  return { ...computeActivity(input), lastEventAt: input.lastEventAt };
}

function computeActivity({
  messages,
  stoppingAt,
  approvalSince = 0,
}: DeriveActivityInput): Activity {

  const lastAssistant = [...messages].reverse().find((m) => m.info.role === "assistant");
  const lastUser = [...messages].reverse().find((m) => m.info.role === "user");
  const turnStartedAt =
    lastUser?.info.time.created ?? lastAssistant?.info.time.created ?? Date.now();
  const fallback = lastAssistant
    ? lastKnownMoment(lastAssistant.parts, lastAssistant.info.time.created)
    : turnStartedAt;

  if (stoppingAt) return { kind: "stopping", since: stoppingAt, turnStartedAt };
  if (approvalSince > 0) return { kind: "approval", since: approvalSince, turnStartedAt };
  if (!lastAssistant) return { kind: "starting", since: turnStartedAt, turnStartedAt };

  // 从最后往前找最近一个「还在进行」的 part，先撞到谁就是当前阶段
  for (let i = lastAssistant.parts.length - 1; i >= 0; i -= 1) {
    const part = lastAssistant.parts[i];

    if (part.type === "tool") {
      const tool = part as ToolPart;
      const status = tool.state?.status;
      if (status === "running") {
        return {
          kind: "tool-run",
          since: partStart(part, fallback),
          turnStartedAt,
          tool: tool.tool,
        };
      }
      if (status === "pending") {
        const input = tool.state?.input;
        const ready = Boolean(input && Object.keys(input).length > 0);
        return {
          kind: ready ? "tool-queued" : "tool-input",
          since: partStart(part, fallback),
          turnStartedAt,
          tool: tool.tool,
        };
      }
      continue;
    }

    if (part.type === "reasoning") {
      const time = (part as { time?: { start?: number; end?: number } }).time;
      if (!time?.end) {
        const text = (part as { text?: string }).text ?? "";
        return {
          kind: "thinking",
          since: partStart(part, fallback),
          turnStartedAt,
          preview: tailPreview(text),
        };
      }
      continue;
    }

    if (part.type === "text") {
      const time = (part as { time?: { start?: number; end?: number } }).time;
      if (!time?.end) {
        return { kind: "writing", since: partStart(part, fallback), turnStartedAt };
      }
      continue;
    }
  }

  // 有消息但没有任何活动 part：模型正在准备下一步（step-start 之后、第一个 part 之前）
  return { kind: "starting", since: fallback, turnStartedAt };
}

/** 状态行文案：只描述当前真实阶段 */
export function describeActivity(activity: Activity): string {
  switch (activity.kind) {
    case "starting":
      return "等待模型响应";
    case "thinking":
      return "思考中";
    case "writing":
      return "输出中";
    case "tool-input":
      return `正在生成 ${activity.tool ?? "工具"} 的参数`;
    case "tool-queued":
      return `${activity.tool ?? "工具"} 排队中`;
    case "tool-run":
      return `正在执行 ${toolLabel(activity.tool)}`;
    case "approval":
      return "等待你确认权限";
    case "stopping":
      return "正在停止，等引擎结束当前步骤";
    default:
      return "运行中";
  }
}

/** 秒 → 3:05 / 1:02:03 */
export function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  if (m > 0) return `${m}:${String(sec).padStart(2, "0")}`;
  return `${sec}s`;
}
