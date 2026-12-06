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
}

interface ApprovalState {
  queue: ApprovalRequest[];
  trustedScopes: Record<string, true>;
  push(request: ApprovalRequest): void;
  approve(id: string, rememberScope: boolean): Promise<void>;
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

export const useApproval = create<ApprovalState>()((set, get) => ({
  queue: [],
  trustedScopes: {},

  push(request) {
    const scopeKey = approvalScopeKey(request);
    if (scopeKey && get().trustedScopes[scopeKey]) {
      void window.agent.replyToolApproval?.(request.id, true).catch(() => {});
      return;
    }
    set((state) => state.queue.some((item) => item.id === request.id) ? state : { queue: [...state.queue, request] });
  },

  async approve(id, rememberScope) {
    const request = get().queue.find((item) => item.id === id);
    if (!request) return;
    const scopeKey = rememberScope ? approvalScopeKey(request) : null;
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
