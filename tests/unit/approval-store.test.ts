import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApprovalRequest,
  canRememberApproval,
  useApproval,
} from "../../src/renderer/src/store/approval";

function browserRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  const args = { ref: "e1" };
  return {
    id: "approval-1",
    tool: "browser_click",
    args,
    risk: "high",
    origin: "https://example.com",
    callId: "call-1",
    parameterScope: { mode: "exact", args },
    browser: true,
    ...overrides,
  };
}

let reply: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useApproval.setState({ queue: [], trustedScopes: {} });
  reply = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("window", { agent: { replyToolApproval: reply } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("精确浏览器审批范围", () => {
  it("记住授权只对相同工具 origin 和完全匹配参数的新 callId 生效", async () => {
    useApproval.getState().push(browserRequest());
    await useApproval.getState().approve("approval-1", true);
    expect(reply).toHaveBeenLastCalledWith("approval-1", true);
    useApproval.getState().push(browserRequest({ id: "approval-2", callId: "call-2" }));
    expect(useApproval.getState().queue).toEqual([]);
    expect(reply).toHaveBeenLastCalledWith("approval-2", true);
  });

  it("不会把浏览器站点信任扩散到其他工具", async () => {
    useApproval.getState().push(browserRequest());
    await useApproval.getState().approve("approval-1", true);
    reply.mockClear();
    useApproval.getState().push(browserRequest({
      id: "approval-shell",
      callId: "call-shell",
      tool: "shell.execute",
      args: { command: "whoami" },
      parameterScope: { mode: "exact", args: { command: "whoami" } },
      browser: false,
    }));
    expect(useApproval.getState().queue.map((item) => item.id)).toEqual(["approval-shell"]);
    expect(reply).not.toHaveBeenCalled();
  });

  it("不会跨浏览器工具 origin 或参数范围自动放行", async () => {
    useApproval.getState().push(browserRequest());
    await useApproval.getState().approve("approval-1", true);
    reply.mockClear();
    useApproval.getState().push(browserRequest({ id: "other-origin", callId: "call-other-origin", origin: "https://other.test" }));
    useApproval.getState().push(browserRequest({
      id: "other-args",
      callId: "call-other-args",
      args: { ref: "e2" },
      parameterScope: { mode: "exact", args: { ref: "e2" } },
    }));
    useApproval.getState().push(browserRequest({ id: "other-tool", callId: "call-other-tool", tool: "browser_open" }));
    expect(useApproval.getState().queue.map((item) => item.id)).toEqual(["other-origin", "other-args", "other-tool"]);
    expect(reply).not.toHaveBeenCalled();
  });

  it("缺少 callId 或参数 scope 与 args 不一致时不能记住或自动放行", async () => {
    const missingCall = browserRequest({ id: "missing-call", callId: undefined });
    const mismatched = browserRequest({
      id: "mismatched",
      callId: "call-mismatched",
      parameterScope: { mode: "exact", args: { ref: "e2" } },
    });
    expect(canRememberApproval(missingCall)).toBe(false);
    expect(canRememberApproval(mismatched)).toBe(false);
    useApproval.getState().push(missingCall);
    await useApproval.getState().approve("missing-call", true);
    useApproval.getState().push(missingCall);
    expect(useApproval.getState().queue.map((item) => item.id)).toEqual(["missing-call"]);
    expect(useApproval.getState().trustedScopes).toEqual({});
  });

  it("主进程拒绝回复时不会写入信任范围", async () => {
    reply.mockResolvedValueOnce({ ok: false });
    useApproval.getState().push(browserRequest());
    await useApproval.getState().approve("approval-1", true);
    expect(useApproval.getState().trustedScopes).toEqual({});
  });
});
