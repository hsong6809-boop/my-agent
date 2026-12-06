import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApprovalRequest,
  approvalScopeKey,
  approvalScopeOptions,
  canRememberApproval,
  splitApprovalQueue,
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
    sessionId: "session-1",
    ...overrides,
  };
}

function shellRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "shell-1",
    tool: "shell.execute",
    args: { command: "ls" },
    risk: "high",
    origin: null,
    sessionId: "session-1",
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

describe("审批作用域按会话隔离", () => {
  it("同一工具同一参数的信任不会跨会话自动放行", async () => {
    useApproval.getState().push(browserRequest());
    await useApproval.getState().approve("approval-1", "session-args");
    reply.mockClear();
    useApproval.getState().push(browserRequest({
      id: "other-session",
      callId: "call-other-session",
      sessionId: "session-2",
    }));
    expect(useApproval.getState().queue.map((item) => item.id)).toEqual(["other-session"]);
    expect(reply).not.toHaveBeenCalled();
  });

  it("没有会话归属的审批只能允许这一次", async () => {
    useApproval.getState().push(browserRequest({ sessionId: undefined }));
    await useApproval.getState().approve("approval-1", "session-args");
    expect(useApproval.getState().trustedScopes).toEqual({});
    useApproval.getState().push(browserRequest({ id: "again", callId: "call-again", sessionId: undefined }));
    expect(useApproval.getState().queue.map((item) => item.id)).toEqual(["again"]);
  });

  it("本工具本会话范围只放行同会话同工具，参数换掉也算", async () => {
    useApproval.getState().push(shellRequest());
    await useApproval.getState().approve("shell-1", "session-tool");
    reply.mockClear();
    useApproval.getState().push(shellRequest({ id: "shell-2", args: { command: "rm -rf build" } }));
    expect(useApproval.getState().queue).toEqual([]);
    expect(reply).toHaveBeenCalledWith("shell-2", true);
    useApproval.getState().push(shellRequest({ id: "shell-3", sessionId: "session-2" }));
    expect(useApproval.getState().queue.map((item) => item.id)).toEqual(["shell-3"]);
  });

  it("approvalScopeKey 的浏览器分支保持原样，只在信任表键上叠会话", () => {
    const request = browserRequest();
    expect(approvalScopeKey(request)).toBe(approvalScopeKey(browserRequest({ sessionId: "session-2" })));
    expect(JSON.parse(approvalScopeKey(request) ?? "{}")).toEqual({
      tool: "browser_click",
      origin: "https://example.com",
      parameterScope: { mode: "exact", args: { ref: "e1" } },
    });
  });
});

describe("记住范围单选组", () => {
  it("浏览器写工具不能用工具整体范围，其余两档可选", () => {
    const options = approvalScopeOptions(browserRequest());
    expect(options.map((option) => option.value)).toEqual(["once", "session-args", "session-tool"]);
    expect(options[0].disabledReason).toBeNull();
    expect(options[1].disabledReason).toBeNull();
    expect(options[2].disabledReason).toContain("不提供按工具整体放行");
  });

  it("浏览器写工具缺调用身份时同参数档也置灰并写明原因", () => {
    const options = approvalScopeOptions(browserRequest({ callId: undefined }));
    expect(options[1].disabledReason).toContain("缺少完整调用身份");
  });

  it("没有会话归属时后两档都置灰并写明原因", () => {
    const options = approvalScopeOptions(shellRequest({ sessionId: undefined }));
    expect(options.filter((option) => option.disabledReason).map((option) => option.value))
      .toEqual(["session-args", "session-tool"]);
    expect(options[1].disabledReason).toContain("没有会话归属");
    expect(options[2].disabledReason).toContain("没有会话归属");
  });
});

describe("审批按会话分组", () => {
  it("非当前会话折叠，缺会话归属的留在当前会话", () => {
    const { current, others } = splitApprovalQueue(
      [
        shellRequest({ id: "mine", sessionId: "session-1" }),
        shellRequest({ id: "theirs", sessionId: "session-2" }),
        shellRequest({ id: "unknown", sessionId: undefined }),
      ],
      "session-1",
    );
    expect(current.map((item) => item.id)).toEqual(["mine", "unknown"]);
    expect(others.map((item) => item.id)).toEqual(["theirs"]);
  });
});
