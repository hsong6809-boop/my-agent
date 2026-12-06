import { beforeEach, describe, expect, it } from "vitest";
import { useApp } from "../../src/renderer/src/store/app-store";
import { useRuntime } from "../../src/renderer/src/store/runtime-store";
import { initialEngineState } from "../../src/renderer/src/store/adapter";
import {
  clearInterruptedRuns,
  failInterruptedSubagents,
  initialRuntimeState,
  interruptedSessionIds,
} from "../../src/renderer/src/store/runtime-adapter";
import type { SubagentRun } from "../../src/renderer/src/lib/runtime-types";

const run = (id: string, over: Partial<SubagentRun> = {}): SubagentRun => ({
  id,
  parentTaskId: "task_1",
  parentSessionId: "ses_a",
  agentName: "general",
  prompt: "把文档补一遍",
  status: "running",
  usage: { steps: 2, tokens: 10, cost: 0, durationMs: 100 },
  createdAt: 10,
  updatedAt: 20,
  ...over,
});

describe("interruptedSessionIds 读 payload", () => {
  it("认可 sessionIds / sessions 两种字段，非字符串一律丢掉", () => {
    expect(interruptedSessionIds({ sessionIds: ["ses_a", "ses_b"] })).toEqual(["ses_a", "ses_b"]);
    expect(interruptedSessionIds({ sessions: ["ses_c"] })).toEqual(["ses_c"]);
    expect(interruptedSessionIds({ sessionIds: ["ses_a", 1, "", null] })).toEqual(["ses_a"]);
  });

  it("没有列表时返回空数组（= 全部作废）", () => {
    expect(interruptedSessionIds(undefined)).toEqual([]);
    expect(interruptedSessionIds({})).toEqual([]);
  });
});

describe("failInterruptedSubagents 把在飞子代理就地置失败", () => {
  const state = {
    ...initialRuntimeState,
    subagents: {
      a1: run("a1"),
      a2: run("a2", { status: "waiting_permission" }),
      a3: run("a3", { status: "succeeded", updatedAt: 30 }),
      b1: run("b1", { parentSessionId: "ses_b", childSessionId: "ses_b_child" }),
    },
  };

  it("只动被中断会话里仍在跑的子代理，字段与 SubagentStore 一致", () => {
    const next = failInterruptedSubagents(state, {
      sessionIds: ["ses_a"],
      reason: "引擎已中断",
      at: 99,
    });
    expect(next.subagents.a1.status).toBe("failed");
    expect(next.subagents.a1.error).toContain("引擎已中断");
    expect(next.subagents.a1.updatedAt).toBe(99);
    expect(next.subagents.a2.status).toBe("failed");
    // 已完成的子代理保持原样
    expect(next.subagents.a3).toEqual(state.subagents.a3);
    // 别的会话不受影响
    expect(next.subagents.b1.status).toBe("running");
  });

  it("也能按子会话 id 命中", () => {
    const next = failInterruptedSubagents(state, { sessionIds: ["ses_b_child"], at: 99 });
    expect(next.subagents.b1.status).toBe("failed");
    expect(next.subagents.a1.status).toBe("running");
  });

  it("没有会话列表时把所有在飞的都收掉", () => {
    const next = failInterruptedSubagents(state, { sessionIds: [], at: 99 });
    expect(next.subagents.a1.status).toBe("failed");
    expect(next.subagents.a2.status).toBe("failed");
    expect(next.subagents.b1.status).toBe("failed");
    expect(next.subagents.a3.status).toBe("succeeded");
  });

  it("没有可改的子代理时返回原对象，避免无意义重渲染", () => {
    const done = { ...initialRuntimeState, subagents: { a3: run("a3", { status: "succeeded" }) } };
    expect(failInterruptedSubagents(done, { sessionIds: ["ses_a"], at: 99 })).toBe(done);
  });
});

describe("clearInterruptedRuns 清运行态", () => {
  it("清掉指定会话的 busy / sessionBusy / stopping，并收掉 sending", () => {
    const next = clearInterruptedRuns(
      {
        sessionId: "ses_a",
        status: { ses_a: "busy", ses_b: "busy" },
        sessionBusy: { ses_a: true, ses_b: true },
        stopping: { ses_a: 111 },
        sending: true,
      },
      ["ses_a"],
    );
    expect(next.status).toEqual({ ses_a: "idle", ses_b: "busy" });
    expect(next.sessionBusy).toEqual({ ses_b: true });
    expect(next.stopping).toEqual({});
    expect(next.sending).toBe(false);
  });

  it("当前会话没被中断时不动 sending", () => {
    const next = clearInterruptedRuns(
      {
        sessionId: "ses_a",
        status: { ses_a: "busy" },
        sessionBusy: { ses_a: true },
        stopping: {},
        sending: true,
      },
      ["ses_b"],
    );
    expect(next.sending).toBe(true);
  });

  it("没有会话列表时整体作废", () => {
    const next = clearInterruptedRuns(
      {
        sessionId: "ses_a",
        status: { ses_a: "busy", ses_b: "busy" },
        sessionBusy: { ses_a: true },
        stopping: { ses_a: 1 },
        sending: true,
      },
      [],
    );
    expect(next.status).toEqual({});
    expect(next.sessionBusy).toEqual({});
    expect(next.stopping).toEqual({});
    expect(next.sending).toBe(false);
  });
});

describe("engine.interrupted 落到 store", () => {
  beforeEach(() => {
    useRuntime.setState(initialRuntimeState);
    useApp.setState({
      projectId: "proj_1",
      sessionId: "ses_a",
      sending: true,
      sessionBusy: { ses_a: true },
      stopping: { ses_a: 123 },
      interruptedTurns: {},
      notice: null,
      engine: {
        ...initialEngineState,
        status: { ses_a: "busy" },
        messages: {
          ses_a: [
            {
              info: { id: "msg_u1", sessionID: "ses_a", role: "user", time: { created: 1 } },
              parts: [{ id: "p_u1", type: "text", text: "帮我改一下" }],
            },
            {
              info: { id: "msg_a1", sessionID: "ses_a", role: "assistant", time: { created: 2 } },
              parts: [{ id: "p_r1", type: "reasoning", text: "先看看" }],
            },
          ],
        },
      },
    });
    useRuntime.setState((state) => ({
      ...state,
      subagents: { a1: run("a1") },
    }));
  });

  it("清掉 busy / sessionBusy / stopping / sending，并把在飞子代理置失败", () => {
    useApp.getState().handleEvent({
      type: "engine.interrupted",
      properties: { projectId: "proj_1", reason: "进程退出", sessionIds: ["ses_a"] },
    } as any);

    const app = useApp.getState();
    expect(app.engine.status.ses_a).toBe("idle");
    expect(app.sessionBusy).toEqual({});
    expect(app.stopping).toEqual({});
    expect(app.sending).toBe(false);
    // 中断轮要能被折叠认出来：记下这一轮的末条助手消息
    expect(Object.keys(app.interruptedTurns)).toEqual(["msg_a1"]);
    expect(app.notice).toContain("中断");

    const runtime = useRuntime.getState();
    expect(runtime.subagents.a1.status).toBe("failed");
    expect(runtime.subagents.a1.error).toContain("中断");
  });

  it("别的事件的项目不会被动", () => {
    useApp.getState().handleEvent({
      type: "engine.interrupted",
      properties: { projectId: "proj_other", sessionIds: ["ses_a"] },
    } as any);

    expect(useApp.getState().engine.status.ses_a).toBe("busy");
    expect(useApp.getState().sessionBusy).toEqual({ ses_a: true });
    expect(useRuntime.getState().subagents.a1.status).toBe("running");
  });
});
