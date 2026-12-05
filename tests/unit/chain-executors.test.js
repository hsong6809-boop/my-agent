import { describe, expect, it, vi } from "vitest";
import { AgentExecutor } from "../../src/main/chains/executors/agent";
import { HumanExecutor, InputExecutor } from "../../src/main/chains/executors/form";
import { MapExecutor } from "../../src/main/chains/executors/map";
import { ProcessorExecutor } from "../../src/main/chains/executors/processor";
import { RetrievalExecutor } from "../../src/main/chains/executors/retrieval";
import { ScriptExecutor } from "../../src/main/chains/executors/script";
import { SubchainExecutor } from "../../src/main/chains/executors/subchain";
import { ToolExecutor } from "../../src/main/chains/executors/tool";
import { ValidatorExecutor } from "../../src/main/chains/executors/validator";
import {
  EXECUTOR_VERSIONS,
  createExecutorRegistry,
} from "../../src/main/chains/executors/executor-registry";

function abortedSignal() {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

function fakeEngine({ text = "{}", usage = {}, sendError } = {}) {
  return {
    createSession: vi.fn(async () => ({ id: "session-1" })),
    sendMessage: vi.fn(async () => {
      if (sendError) throw sendError;
      return { text, usage };
    }),
    snapshot: vi.fn(() => ({ messages: [] })),
    abortSession: vi.fn(async () => {}),
  };
}

describe("executor registry", () => {
  it("registers the ten built-in executors with versions", () => {
    const registry = createExecutorRegistry();
    const types = registry.list().map((entry) => entry.type).sort();
    expect(types).toEqual(["agent", "human", "input", "map", "processor", "retrieval", "script", "subchain", "tool", "validator"]);
    expect(Object.keys(EXECUTOR_VERSIONS).sort()).toEqual(types);
    for (const type of types) expect(typeof registry.get(type).execute).toBe("function");
    expect(() => registry.get("ghost")).toThrow(expect.objectContaining({ code: "CHAIN_EXECUTOR_NOT_FOUND" }));
  });
});

describe("AgentExecutor", () => {
  it("sends a resolved prompt and parses JSON output with usage", async () => {
    const engine = fakeEngine({ text: JSON.stringify({ answer: 42 }), usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.02 } });
    const executor = new AgentExecutor();
    const result = await executor.execute(
      { id: "think", name: "思考", config: { prompt: "问题: {{input.question}}" } },
      { question: "天气" },
      { services: { engine }, runId: "run-1" },
    );
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ answer: 42 });
    expect(result.sessionId).toBe("session-1");
    expect(result.usage).toMatchObject({ totalTokens: 7, costUsd: 0.02 });
    expect(result.artifacts).toEqual([{ type: "agent-session", sessionId: "session-1" }]);
    expect(engine.sendMessage.mock.calls[0][1].text).toContain("问题: 天气");
  });

  it("falls back to the default agent when the model invents an agent template name", async () => {
    const engine = {
      createSession: vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('Agent not found: "research-architect". Available agents: build, explore, general'), { code: "ENGINE_ERROR" }))
        .mockResolvedValueOnce({ id: "session-2" }),
      sendMessage: vi.fn(async () => ({ text: JSON.stringify({ ok: true }) })),
      snapshot: vi.fn(() => ({ messages: [] })),
      abortSession: vi.fn(async () => {}),
    };

    const result = await new AgentExecutor().execute(
      { id: "design", name: "设计", config: { prompt: "hi", agent: "research-architect" } },
      {},
      { services: { engine }, runId: "run-1" },
    );

    expect(result.status).toBe("succeeded");
    expect(engine.createSession).toHaveBeenCalledTimes(2);
    expect(engine.createSession.mock.calls[1][0].agent).toBeUndefined();
    expect(result.logs.join(" ")).toContain("agent:fallback:research-architect->default");
  });

  it("exposes the current map item to the agent prompt scope", async () => {
    const engine = fakeEngine({ text: JSON.stringify({ ok: true }) });
    await new AgentExecutor().execute(
      { id: "analyze", name: "分析", config: { prompt: "问题：{{item.question}}" } },
      { question: "top" },
      { services: { engine }, item: { question: "子问题 A" }, index: 0 },
    );
    expect(engine.sendMessage.mock.calls[0][1].text).toContain("问题：子问题 A");
  });

  it("falls back to { text } for non-JSON replies and wraps engine failures", async () => {
    const executor = new AgentExecutor();
    const plain = await executor.execute({ id: "a", config: { prompt: "hi" } }, {}, { services: { engine: fakeEngine({ text: "纯文本答复" }) } });
    expect(plain.output).toEqual({ text: "纯文本答复" });

    await expect(new AgentExecutor().execute({ id: "a", config: {} }, {}, {}))
      .rejects.toMatchObject({ code: "CHAIN_ENGINE_UNAVAILABLE" });

    const failing = fakeEngine({ sendError: new Error("模型不可用") });
    await expect(executor.execute({ id: "a", config: { prompt: "hi" } }, {}, { services: { engine: failing } }))
      .rejects.toMatchObject({ code: "CHAIN_AGENT_FAILED", details: { sessionId: "session-1" } });
    expect(failing.abortSession).toHaveBeenCalledWith("session-1", expect.anything());
  });
});

describe("ValidatorExecutor", () => {
  it("skips minScore blocking when the output has no score", async () => {
    const executor = new ValidatorExecutor();
    const result = await executor.execute(
      { id: "v", config: { schema: { type: "object" }, rules: [], minScore: 0.85 } },
      { report: {} },
    );
    expect(result.status).toBe("succeeded");
    expect(result.logs).toContain("validator:minScore:skipped:no-score");
  });
});

describe("MapExecutor", () => {
  it("resolves itemsFrom against upstream node outputs when prefixed by node id", async () => {
    const executor = new MapExecutor();
    const result = await executor.execute(
      {
        id: "fan",
        config: {
          itemsFrom: "source.result.items",
          subflow: [{ id: "step", type: "processor", config: {}, dependsOn: [] }],
        },
      },
      { items: ["a", "b"] },
      {
        outputs: { source: { result: { items: ["a", "b"] } } },
        executeNode: async (step, input) => ({ status: "succeeded", output: input }),
      },
    );
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual(["a", "b"]);
  });
});

describe("ScriptExecutor", () => {
  const executor = new ScriptExecutor();

  it("evaluates expressions and function bodies inside the sandbox", async () => {
    const expression = await executor.execute({ id: "s1", config: { code: "input.value * 2" } }, { value: 21 });
    expect(expression).toMatchObject({ status: "succeeded", output: 42 });

    const body = await executor.execute(
      { id: "s2", config: { code: "console.log('step', input.value); return { doubled: input.value * 2 };" } },
      { value: 4 },
    );
    expect(body.output).toEqual({ doubled: 8 });
    expect(body.logs).toEqual(["step 4"]);

    const sandbox = await executor.execute({ id: "s3", config: { code: "({ require: typeof require, process: typeof process })" } }, {});
    expect(sandbox.output).toEqual({ require: "undefined", process: "undefined" });
  });

  it("kills an infinite loop at the configured timeout", async () => {
    const startedAt = Date.now();
    await expect(executor.execute({ id: "loop", config: { code: "while (true) {}", timeoutMs: 60 } }, {}))
      .rejects.toMatchObject({ code: "CHAIN_SCRIPT_TIMEOUT" });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("rejects invalid code, missing code, unsupported runtimes and aborts", async () => {
    await expect(executor.execute({ id: "bad", config: { code: "return (" } }, {}))
      .rejects.toMatchObject({ code: "CHAIN_SCRIPT_INVALID" });
    await expect(executor.execute({ id: "empty", config: {} }, {}))
      .rejects.toMatchObject({ code: "CHAIN_SCRIPT_REQUIRED" });
    await expect(executor.execute({ id: "py", config: { runtime: "python", code: "1" } }, {}))
      .rejects.toMatchObject({ code: "CHAIN_SCRIPT_RUNTIME_UNSUPPORTED" });
    await expect(executor.execute({ id: "abort", config: { code: "1" } }, {}, {}, abortedSignal()))
      .rejects.toMatchObject({ code: "CHAIN_CANCELLED" });
    await expect(executor.execute({ id: "throw", config: { code: "throw new Error('boom')" } }, {}))
      .rejects.toMatchObject({ code: "CHAIN_SCRIPT_FAILED" });
  });
});

describe("ProcessorExecutor", () => {
  const executor = new ProcessorExecutor();

  it("maps, filters, merges and formats input", async () => {
    const items = [{ score: 1 }, { score: 5 }];
    const mapped = await executor.execute(
      { id: "p1", config: { operation: "map", mapping: { value: "{{item.score}}" } } },
      { items },
    );
    expect(mapped.output).toEqual([{ value: 1 }, { value: 5 }]);
    expect(mapped.logs).toEqual(["processor:map:2"]);

    const filtered = await executor.execute(
      { id: "p2", config: { operation: "filter", conditions: [{ path: "item.score", operator: "gte", value: 5 }] } },
      { items },
    );
    expect(filtered.output).toEqual([{ score: 5 }]);

    const merged = await executor.execute(
      { id: "p3", config: { operation: "merge", sources: ["a", "b"] } },
      { a: { x: 1 }, b: { y: 2 } },
    );
    expect(merged.output).toEqual({ x: 1, y: 2 });

    const templated = await executor.execute(
      { id: "p4", config: { operation: "template", template: "你好 {{input.name}}" } },
      { name: "世界" },
    );
    expect(templated.output).toBe("你好 世界");

    const formatted = await executor.execute(
      { id: "p5", config: { operation: "format", format: "upper", source: "text" } },
      { text: "abc" },
    );
    expect(formatted.output).toBe("ABC");
  });

  it("fails on unsupported operations and non-array inputs", async () => {
    await expect(executor.execute({ id: "p", config: { operation: "explode" } }, {}))
      .rejects.toMatchObject({ code: "CHAIN_PROCESSOR_OPERATION_INVALID" });
    await expect(executor.execute({ id: "p", config: { operation: "map" } }, { items: "nope" }))
      .rejects.toMatchObject({ code: "CHAIN_PROCESSOR_ITEMS_INVALID" });
    await expect(executor.execute({ id: "p", config: { operation: "filter", conditions: [{ path: "a", operator: "weird" }] } }, { items: [{}] }))
      .rejects.toMatchObject({ code: "CHAIN_PROCESSOR_OPERATOR_INVALID" });
  });
});

describe("ToolExecutor", () => {
  const executor = new ToolExecutor();

  it("invokes the configured tool with mapped arguments", async () => {
    const invokeTool = vi.fn(async (name, args) => ({ name, args }));
    const result = await executor.execute(
      { id: "t", config: { tool: "search", arguments: { q: "{{input.query}}" } } },
      { query: "链路" },
      { invokeTool },
    );
    expect(result).toMatchObject({ status: "succeeded", output: { name: "search", args: { q: "链路" } } });
    expect(invokeTool).toHaveBeenCalledWith("search", { q: "链路" }, expect.objectContaining({ signal: undefined }));
  });

  it("requires a context and a tool name", async () => {
    await expect(executor.execute({ id: "t", config: { tool: "search" } }, {}, {}))
      .rejects.toMatchObject({ code: "CHAIN_TOOL_UNAVAILABLE" });
    await expect(executor.execute({ id: "t", config: {} }, {}, { invokeTool: async () => ({}) }))
      .rejects.toMatchObject({ code: "CHAIN_TOOL_NAME_REQUIRED" });
  });

  it("returns a waiting permission state when the tool needs approval", async () => {
    const invokeTool = vi.fn(async () => {
      throw Object.assign(new Error("approval"), { code: "CHAIN_APPROVAL_REQUIRED" });
    });
    const result = await executor.execute(
      { id: "t", name: "搜索", config: { toolName: "search", mcpServerId: "docs", toolArgs: { q: "x" } } },
      {},
      { invokeTool, approvals: {} },
    );
    expect(result).toMatchObject({
      status: "waiting_permission",
      waiting: {
        kind: "permission",
        config: { approvalType: "tool", tool: "search" },
      },
    });
    expect(invokeTool).toHaveBeenCalledWith("search", { q: "x" }, expect.objectContaining({ mcpServerId: "docs", approved: false }));
  });
});

describe("RetrievalExecutor", () => {
  const executor = new RetrievalExecutor();

  it("returns query and hits from the memory service", async () => {
    const searchMemory = vi.fn(async () => ({ results: [{ id: "m1" }] }));
    const result = await executor.execute(
      { id: "r", config: { query: "规范", topK: 2 } },
      {},
      { searchMemory, projectId: "p1" },
    );
    expect(result.output).toEqual({ query: "规范", results: [{ id: "m1" }] });
    expect(searchMemory.mock.calls[0][0]).toMatchObject({ query: "规范", topK: 2, projectId: "p1" });
    expect(result.status).toBe("succeeded");
  });

  it("rejects missing services and empty queries", async () => {
    await expect(executor.execute({ id: "r", config: { query: "x" } }, {}, {}))
      .rejects.toMatchObject({ code: "CHAIN_RETRIEVAL_UNAVAILABLE" });
    await expect(executor.execute({ id: "r", config: { query: "  " } }, {}, { searchMemory: async () => [] }))
      .rejects.toMatchObject({ code: "CHAIN_RETRIEVAL_QUERY_REQUIRED" });
  });
});

describe("MapExecutor", () => {
  const executor = new MapExecutor();
  const steps = [{ id: "step1", type: "processor" }];

  function echoContext(options = {}) {
    let active = 0;
    let peak = 0;
    const context = {
      get peak() { return peak; },
      executeNode: async (step, input) => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
          if (options.failOn !== undefined && input.value === options.failOn) throw new Error(`条目 ${input.value} 失败`);
          if (options.hangOn !== undefined && input.value === options.hangOn) return new Promise(() => {});
          return { output: { value: input.value * 2 }, status: "succeeded" };
        } finally {
          active -= 1;
        }
      },
    };
    return context;
  }

  it("caps items at maxItems and honours the concurrency limit", async () => {
    const context = echoContext({ delayMs: 5 });
    const result = await executor.execute(
      { id: "m", config: { subflow: steps, maxItems: 3, concurrency: 2 } },
      { items: [1, 2, 3, 4, 5].map((value) => ({ value })) },
      context,
    );
    expect(result.output).toEqual([{ value: 2 }, { value: 4 }, { value: 6 }]);
    expect(context.peak).toBe(2);
    expect(result.logs).toContain("map:truncated:2");
    expect(result.status).toBe("succeeded");
  });

  it("stops on the first failure with fail_fast", async () => {
    const result = await executor.execute(
      { id: "m", config: { subflow: steps, concurrency: 1, failureStrategy: "fail_fast" } },
      { items: [1, 2, 3].map((value) => ({ value })) },
      echoContext({ failOn: 2 }),
    );
    expect(result.status).toBe("failed");
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ index: 1, item: { value: 2 } });
    expect(result.output).toEqual([{ value: 2 }]);
  });

  it("collects failures and keeps succeeding items with the continue strategy", async () => {
    const result = await executor.execute(
      { id: "m", config: { subflow: steps, concurrency: 1, failureStrategy: "continue" } },
      { items: [1, 2, 3].map((value) => ({ value })) },
      echoContext({ failOn: 2 }),
    );
    expect(result.status).toBe("succeeded");
    expect(result.failures).toHaveLength(1);
    expect(result.output).toEqual([{ value: 2 }, { value: 6 }]);
    expect(result.logs).toContain("map:failed:1");
  });

  it("fails an item that exceeds itemTimeoutMs", async () => {
    const result = await executor.execute(
      { id: "m", config: { subflow: steps, concurrency: 1, itemTimeoutMs: 40, failureStrategy: "fail_fast" } },
      { items: [{ value: 1 }, { value: 7 }] },
      echoContext({ hangOn: 7 }),
    );
    expect(result.status).toBe("failed");
    expect(result.failures[0]).toMatchObject({ index: 1, code: "CHAIN_MAP_ITEM_TIMEOUT" });
  });

  it("rejects invalid configuration", async () => {
    const context = echoContext();
    await expect(executor.execute({ id: "m", config: { subflow: steps } }, {}, {}))
      .rejects.toMatchObject({ code: "CHAIN_MAP_EXECUTE_UNAVAILABLE" });
    await expect(executor.execute({ id: "m", config: { subflow: steps } }, { items: "nope" }, context))
      .rejects.toMatchObject({ code: "CHAIN_MAP_ITEMS_INVALID" });
    await expect(executor.execute({ id: "m", config: { subflow: [] } }, { items: [] }, context))
      .rejects.toMatchObject({ code: "CHAIN_MAP_SUBFLOW_INVALID" });
    await expect(executor.execute({ id: "m", config: { subflow: steps, failureStrategy: "ignore" } }, { items: [{ value: 1 }] }, context))
      .rejects.toMatchObject({ code: "CHAIN_MAP_FAILURE_STRATEGY_INVALID" });
    await expect(executor.execute({ id: "m", config: { subflow: steps, mergeRule: "magic" } }, { items: [{ value: 1 }] }, context))
      .rejects.toMatchObject({ code: "CHAIN_MAP_MERGE_RULE_INVALID" });
    await expect(executor.execute({ id: "m", config: { subflow: steps, maxItems: 0 } }, { items: [{ value: 1 }] }, context))
      .rejects.toMatchObject({ code: "CHAIN_INVALID_CONFIG" });
  });
});

describe("InputExecutor and HumanExecutor", () => {
  it("waits for a form submission and then emits the response", async () => {
    const input = new InputExecutor();
    const node = { id: "ask", name: "补充信息", config: { fields: [{ name: "topic", label: "主题", required: true }] } };
    const waiting = await input.execute(node, {});
    expect(waiting.status).toBe("waiting_input");
    expect(waiting.waiting).toMatchObject({ type: "input", nodeId: "ask" });
    expect(waiting.waiting.form.fields[0]).toMatchObject({ name: "topic", required: true });
    expect(waiting.logs).toEqual(["input:waiting_input"]);

    const submitted = await input.execute(node, { inputResponse: { topic: "链路" } });
    expect(submitted).toMatchObject({ status: "succeeded", output: { topic: "链路" }, logs: ["input:submitted"] });
  });

  it("waits for human review and then emits the response", async () => {
    const human = new HumanExecutor();
    const node = { id: "review", name: "人工审核", config: { form: { title: "确认", fields: [{ name: "ok", type: "boolean" }] } } };
    const waiting = await human.execute(node, {});
    expect(waiting.status).toBe("waiting_input");
    expect(waiting.waiting).toMatchObject({ type: "human", form: { title: "确认" } });

    const submitted = await human.execute(node, { humanResponse: { ok: true } });
    expect(submitted).toMatchObject({ status: "succeeded", output: { ok: true }, logs: ["human:submitted"] });
  });
});

describe("SubchainExecutor", () => {
  const executor = new SubchainExecutor();

  it("maps input/output and records the child run", async () => {
    const startSubchain = vi.fn(async (options) => ({ runId: "child-1", status: "succeeded", output: { value: options.input.value + 1 } }));
    const result = await executor.execute(
      { id: "sub", config: { chainId: "chain-1", inputMapping: { value: "{{input.value}}" }, outputMapping: { result: "{{output.value}}" } } },
      { value: 1 },
      { startSubchain, runId: "run-1", chainId: "chain-2" },
    );
    expect(result).toMatchObject({ status: "succeeded", output: { result: 2 }, artifacts: [{ type: "subchain-run", runId: "child-1" }] });
    expect(startSubchain.mock.calls[0][0]).toMatchObject({ chainId: "chain-1", parentRunId: "run-1", depth: 1, maxDepth: 5 });
  });

  it("rejects depth overflow, missing context and failed children", async () => {
    await expect(executor.execute({ id: "sub", config: { chainId: "c" } }, {}, {}))
      .rejects.toMatchObject({ code: "CHAIN_SUBCHAIN_UNAVAILABLE" });
    await expect(executor.execute({ id: "sub", config: {} }, {}, { startSubchain: async () => ({}) }))
      .rejects.toMatchObject({ code: "CHAIN_SUBCHAIN_ID_REQUIRED" });
    await expect(executor.execute({ id: "sub", config: { chainId: "c", maxDepth: 2 } }, {}, {
      startSubchain: async () => ({ status: "succeeded" }),
      subchainDepth: 2,
    })).rejects.toMatchObject({ code: "CHAIN_SUBCHAIN_DEPTH_EXCEEDED" });

    const failed = await executor.execute({ id: "sub", config: { chainId: "c" } }, {}, {
      startSubchain: async () => ({ runId: "child-2", status: "failed", error: { code: "BOOM", message: "子链路报错" } }),
    });
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatchObject({ code: "BOOM" });
  });
});

describe("ValidatorExecutor", () => {
  const executor = new ValidatorExecutor();

  it("passes valid payloads and reports schema issues for invalid ones", async () => {
    const node = { id: "v", config: { schema: { type: "object", required: ["answer"], properties: { answer: { type: "string" } } } } };
    const passed = await executor.execute(node, { answer: "ok" });
    expect(passed).toMatchObject({ status: "succeeded", output: { valid: true, passed: true } });
    expect(passed.logs).toEqual(["validator:passed:0"]);

    const failed = await executor.execute(node, { answer: 1 });
    expect(failed.status).toBe("failed");
    expect(failed.output.valid).toBe(false);
    expect(failed.issues.length).toBeGreaterThan(0);
    expect(failed.error).toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("applies quality rules and rejects unknown ones", async () => {
    const strict = { id: "v", config: { qualityRules: [{ type: "contains", path: "text", value: "合规" }, { type: "min-score", path: "score", value: 80 }] } };
    const passed = await executor.execute(strict, { text: "内容合规", score: 90 });
    expect(passed.status).toBe("succeeded");

    const failed = await executor.execute(strict, { text: "内容违规", score: 10 });
    expect(failed.status).toBe("failed");
    expect(failed.issues.map((item) => item.code)).toEqual(expect.arrayContaining(["QUALITY_CONTAINS", "QUALITY_MIN_SCORE"]));

    await expect(executor.execute({ id: "v", config: { qualityRules: [{ type: "telepathy" }] } }, {}))
      .rejects.toMatchObject({ code: "CHAIN_QUALITY_RULE_INVALID" });
    await expect(executor.execute({ id: "v", config: {} }, {}))
      .rejects.toMatchObject({ code: "CHAIN_VALIDATOR_RULES_REQUIRED" });
    await expect(executor.execute({ id: "v", config: { qualityRules: "nope" } }, {}))
      .rejects.toMatchObject({ code: "CHAIN_QUALITY_RULES_INVALID" });
    await expect(executor.execute({ id: "v", config: { schema: "{not json" } }, {}))
      .rejects.toMatchObject({ code: "CHAIN_SCHEMA_INVALID" });
  });
});
