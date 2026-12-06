import { create } from "zustand";

export interface ApprovalParameterScope {
  mode: "exact";
  args: Record<string, unknown>;
}

export interface ApprovalRequest {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  risk: string;
  origin: string | null;
  callId?: string;
  parameterScope?: ApprovalParameterScope;
  browser?: boolean;
  /**
   * 归属会话。主进程的审批事件本身不带会话，由 app-store 在收到时按当前会话打标，
   * 切走之后这条审批就折叠进「其他会话」。
   */
  sessionId?: string;
}

/** 「记住范围」只有三档，once 不写信任表；另两档都只在所属会话内生效 */
export type ApprovalScope = "once" | "session-args" | "session-tool";

export interface ApprovalScopeOption {
  value: ApprovalScope;
  label: string;
  hint: string;
  /** null=可选；否则就是置灰原因，就地展示给用户 */
  disabledReason: string | null;
}

interface ApprovalState {
  queue: ApprovalRequest[];
  trustedScopes: Record<string, true>;
  push(request: ApprovalRequest): void;
  approve(id: string, scope?: ApprovalScope | boolean): Promise<void>;
  reject(id: string): Promise<void>;
  expire(id: string): void;
}

const BROWSER_TRUST_TOOLS = new Set(["browser_click", "browser_type"]);

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalValue(item)]),
    );
  }
  return value;
}

function canonicalArgs(args: Record<string, unknown> | undefined): string {
  return JSON.stringify(canonicalValue(args ?? {}));
}

function validOrigin(origin: string | null): origin is string {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    return ["http:", "https:"].includes(parsed.protocol) && parsed.origin === origin;
  } catch {
    return false;
  }
}

export function isBrowserApproval(request: ApprovalRequest): boolean {
  return request.browser === true
    && BROWSER_TRUST_TOOLS.has(request.tool)
    && validOrigin(request.origin)
    && typeof request.callId === "string"
    && request.callId.length > 0
    && request.callId.length <= 128
    && request.parameterScope?.mode === "exact"
    && canonicalArgs(request.args) === canonicalArgs(request.parameterScope.args);
}

export function canRememberApproval(request: ApprovalRequest): boolean {
  return isBrowserApproval(request);
}

export function approvalScopeKey(request: ApprovalRequest): string | null {
  if (request.browser === true) {
    if (!canRememberApproval(request)) return null;
    return JSON.stringify({
      tool: request.tool,
      origin: request.origin,
      parameterScope: request.parameterScope,
    });
  }
  // 非浏览器工具按「工具 + 参数签名」记住，仅参数完全一致的调用才会放行。
  if (!request.tool) return null;
  return JSON.stringify({ tool: request.tool, args: canonicalArgs(request.args) });
}

export function approvalSessionId(request: ApprovalRequest): string | null {
  const id = request.sessionId?.trim();
  return id ? id : null;
}

/**
 * 信任表的键：在既有 approvalScopeKey 之上再套一层会话归属。
 * approvalScopeKey 本身的语义不变，会话维度只加在这一层，所以 A 会话记住的范围不会在 B 会话自动放行。
 */
export function approvalTrustKey(
  request: ApprovalRequest,
  scope: Exclude<ApprovalScope, "once">,
): string | null {
  const session = approvalSessionId(request);
  if (!session) return null;
  if (scope === "session-tool") {
    // 浏览器写工具只能精确到参数范围（isBrowserApproval 的前提），不提供按工具整体放行
    if (!request.tool || request.browser === true) return null;
    return JSON.stringify({ scope: "tool", session, tool: request.tool });
  }
  const params = approvalScopeKey(request);
  if (!params) return null;
  return JSON.stringify({ scope: "args", session, params });
}

const NO_SESSION_REASON = "这条审批没有会话归属，只能允许这一次";
const NO_TOOL_REASON = "缺少工具信息，只能允许这一次";

/** 「记住范围」单选组：不可用的档位带 disabledReason，由卡片就地置灰并写明原因 */
export function approvalScopeOptions(request: ApprovalRequest): ApprovalScopeOption[] {
  const session = approvalSessionId(request);
  const paramsKey = approvalTrustKey(request, "session-args");
  const toolKey = approvalTrustKey(request, "session-tool");
  const browser = request.browser === true;
  return [
    {
      value: "once",
      label: "仅本次",
      hint: "只允许这一次调用，下次同样的调用还会问你",
      disabledReason: null,
    },
    {
      value: "session-args",
      label: "本会话同参数",
      hint: browser
        ? `本会话内 ${request.tool} @ ${request.origin ?? "该站点"} 且参数完全一致的调用不再询问`
        : `本会话内 ${request.tool || "该工具"} 且参数完全一致的调用不再询问`,
      disabledReason: !session
        ? NO_SESSION_REASON
        : !paramsKey
          ? (browser
            ? "浏览器写工具缺少完整调用身份（callId / 参数范围），只能允许这一次"
            : NO_TOOL_REASON)
          : null,
    },
    {
      value: "session-tool",
      label: "本工具本会话",
      hint: `本会话内 ${request.tool || "该工具"} 换任何参数都不再询问`,
      disabledReason: !session
        ? NO_SESSION_REASON
        : !toolKey
          ? (browser ? "浏览器写工具只能记住精确参数范围，不提供按工具整体放行" : NO_TOOL_REASON)
          : null,
    },
  ];
}

/**
 * 审批按归属会话分组：非当前会话的折叠成一条摘要。
 * 没有会话归属的审批不能藏起来，直接当作当前会话展示。
 */
export function splitApprovalQueue(
  queue: ApprovalRequest[],
  currentSessionId: string | null | undefined,
): { current: ApprovalRequest[]; others: ApprovalRequest[] } {
  const current: ApprovalRequest[] = [];
  const others: ApprovalRequest[] = [];
  const active = currentSessionId ?? null;
  for (const request of queue) {
    const owner = approvalSessionId(request);
    if (owner && owner !== active) others.push(request);
    else current.push(request);
  }
  return { current, others };
}

export const useApproval = create<ApprovalState>()((set, get) => ({
  queue: [],
  trustedScopes: {},

  push(request) {
    const paramsKey = approvalTrustKey(request, "session-args");
    const toolKey = approvalTrustKey(request, "session-tool");
    const trusted = get().trustedScopes;
    if ((paramsKey && trusted[paramsKey]) || (toolKey && trusted[toolKey])) {
      void window.agent.replyToolApproval?.(request.id, true).catch(() => {});
      return;
    }
    set((state) => state.queue.some((item) => item.id === request.id) ? state : { queue: [...state.queue, request] });
  },

  async approve(id, scope = "once") {
    const request = get().queue.find((item) => item.id === id);
    if (!request) return;
    // 旧调用点传布尔：true 等价于「本会话同参数」，false 就是仅本次
    const grant: ApprovalScope = typeof scope === "boolean"
      ? (scope ? "session-args" : "once")
      : scope;
    const scopeKey = grant === "once" ? null : approvalTrustKey(request, grant);
    set((state) => ({ queue: state.queue.filter((item) => item.id !== id) }));
    const result = await window.agent.replyToolApproval?.(id, true).catch(() => null);
    if (scopeKey && result?.ok === true) {
      set((state) => ({ trustedScopes: { ...state.trustedScopes, [scopeKey]: true } }));
    }
  },

  async reject(id) {
    set((state) => ({ queue: state.queue.filter((item) => item.id !== id) }));
    await window.agent.replyToolApproval?.(id, false).catch(() => {});
  },

  expire(id) {
    set((state) => ({ queue: state.queue.filter((item) => item.id !== id) }));
  },
}));
