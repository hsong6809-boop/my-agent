import { describe, expect, it } from "vitest";
import { deriveActivity, describeActivity, formatElapsed } from "../../src/renderer/src/lib/activity";

const NOW = 1_700_000_000_000;

function message(role: "user" | "assistant", parts: unknown[], created = NOW - 60_000) {
  return { info: { id: `msg_${role}`, sessionID: "ses_1", role, time: { created } }, parts } as any;
}

describe("deriveActivity", () => {
  it("returns null when the session is idle", () => {
    expect(deriveActivity({ messages: [], busy: false })).toBeNull();
  });

  it("reports waiting-for-engine when no assistant message exists yet", () => {
    const messages = [message("user", [])];
    const activity = deriveActivity({ messages, busy: true });
    expect(activity?.kind).toBe("starting");
  });

  it("treats a pending tool with empty input as generating arguments", () => {
    const messages = [
      message("assistant", [
        { id: "p1", type: "tool", tool: "edit", state: { status: "pending", input: {}, raw: "" } },
      ]),
    ];
    const activity = deriveActivity({ messages, busy: true });
    expect(activity?.kind).toBe("tool-input");
    expect(activity?.tool).toBe("edit");
    expect(describeActivity(activity!)).toBe("正在生成 edit 的参数");
  });

  it("treats a pending tool with input as queued for execution", () => {
    const messages = [
      message("assistant", [
        { id: "p1", type: "tool", tool: "bash", state: { status: "pending", input: { command: "ls" } } },
      ]),
    ];
    expect(deriveActivity({ messages, busy: true })?.kind).toBe("tool-queued");
  });

  it("times a running tool from its own start, not from the turn start", () => {
    const startedAt = NOW - 3_000;
    const messages = [
      message("assistant", [
        { id: "p1", type: "tool", tool: "bash", state: { status: "running", input: { command: "sleep 1" }, time: { start: startedAt } } },
      ]),
    ];
    const activity = deriveActivity({ messages, busy: true });
    expect(activity?.kind).toBe("tool-run");
    expect(activity?.since).toBe(startedAt);
    expect(activity?.turnStartedAt).toBeLessThan(startedAt);
    expect(describeActivity(activity!)).toBe("正在执行 命令");
  });

  it("reports thinking with a tail preview while reasoning is open", () => {
    const text = "先看一下这个文件的结构，然后再决定要不要整体重写。";
    const messages = [
      message("assistant", [
        { id: "p1", type: "reasoning", text, time: { start: NOW - 5_000 } },
      ]),
    ];
    const activity = deriveActivity({ messages, busy: true });
    expect(activity?.kind).toBe("thinking");
    expect(activity?.preview).toBe(text);
    expect(describeActivity(activity!)).toBe("思考中");
  });

  it("reports writing while a text part is still streaming", () => {
    const messages = [
      message("assistant", [{ id: "p1", type: "text", text: "结果如下", time: { start: NOW - 2_000 } }]),
    ];
    expect(deriveActivity({ messages, busy: true })?.kind).toBe("writing");
  });

  it("skips finished parts and falls back to waiting for the next step", () => {
    const messages = [
      message("assistant", [
        { id: "p1", type: "reasoning", text: "想完了", time: { start: NOW - 9_000, end: NOW - 8_000 } },
        { id: "p2", type: "text", text: "说完了", time: { start: NOW - 8_000, end: NOW - 7_000 } },
        { id: "p3", type: "tool", tool: "read", state: { status: "completed", input: {}, time: { start: NOW - 7_000, end: NOW - 6_500 } } },
      ]),
    ];
    expect(deriveActivity({ messages, busy: true })?.kind).toBe("starting");
  });

  it("lets stopping and approval override whatever the model was doing", () => {
    const messages = [
      message("assistant", [
        { id: "p1", type: "reasoning", text: "在想", time: { start: NOW - 5_000 } },
      ]),
    ];
    const stopping = deriveActivity({ messages, busy: true, stoppingAt: NOW - 1_000 });
    expect(stopping?.kind).toBe("stopping");
    expect(stopping?.since).toBe(NOW - 1_000);

    const approval = deriveActivity({ messages, busy: true, approvalSince: NOW - 2_000 });
    expect(approval?.kind).toBe("approval");
    expect(approval?.since).toBe(NOW - 2_000);
  });

  it("formats elapsed times the way the status row shows them", () => {
    expect(formatElapsed(9)).toBe("9s");
    expect(formatElapsed(65)).toBe("1:05");
    expect(formatElapsed(3_725)).toBe("1:02:05");
  });
});
