import { describe, expect, it } from "vitest";
import {
  estimateTokens,
  formatTokens,
  sessionMetrics,
} from "../../src/renderer/src/lib/metrics";

type PartialMessage = {
  id?: string;
  role?: "user" | "assistant";
  created?: number;
  completed?: number | null;
  tokens?: unknown;
  cost?: number;
  parts?: unknown[];
};

let seq = 0;
function message(input: PartialMessage = {}): any {
  seq += 1;
  const created = input.created ?? seq * 1000;
  const completed = input.completed === undefined ? created + 1000 : input.completed;
  return {
    info: {
      id: input.id ?? `m${seq}`,
      sessionID: "ses_1",
      role: input.role ?? "assistant",
      time: completed === null ? { created } : { created, completed },
      tokens: input.tokens,
      cost: input.cost,
    },
    parts: input.parts ?? [],
  };
}

function usage(input: number, output: number, cacheRead = 0, cacheWrite = 0, reasoning = 0) {
  return {
    input,
    output,
    reasoning,
    cache: { read: cacheRead, write: cacheWrite },
  };
}

describe("sessionMetrics：会话级累计", () => {
  it("多轮对话累加所有消息，而不是只取最后一条", () => {
    const messages = [
      message({ created: 1000, completed: 3000, tokens: usage(1000, 200, 400, 0), cost: 0.01 }),
      message({ created: 4000, completed: 5000, tokens: usage(1200, 300, 800, 100), cost: 0.02 }),
      message({ created: 6000, completed: 8000, tokens: usage(1500, 500, 900, 0), cost: 0.03 }),
    ];

    const stats = sessionMetrics(messages, { now: 10_000 });

    expect(stats.totals.input).toBe(3700);
    expect(stats.totals.output).toBe(1000);
    expect(stats.totals.cacheRead).toBe(2100);
    expect(stats.totals.cacheWrite).toBe(100);
    expect(stats.totals.cost).toBeCloseTo(0.06, 6);
    // 最后一条的 output 只有 500，累计是 1000
    expect(stats.totals.output).not.toBe(500);

    // 速度用累计 output / 累计耗时（2000 + 1000 + 2000 = 5000ms）
    expect(stats.elapsedMs).toBe(5000);
    expect(stats.speed).toBeCloseTo(200, 6);

    // 缓存命中用累计：2100 / (3700 + 2100 + 100)
    expect(stats.cacheHit).toBeCloseTo(2100 / 5900, 6);
    expect(stats.streaming).toBe(false);
    expect(stats.live).toBe(false);
  });

  it("缓存命中率与速度按会话聚合，不是最后一条的口径", () => {
    const messages = [
      // 第一条几乎全是缓存命中
      message({ created: 1000, completed: 2000, tokens: usage(0, 100, 900, 0) }),
      // 最后一条完全没有命中：只看最后一条会是 0%
      message({ created: 3000, completed: 4000, tokens: usage(1000, 100, 0, 0) }),
    ];

    const stats = sessionMetrics(messages, { now: 5000 });

    expect(stats.cacheHit).toBeCloseTo(900 / 1900, 6);
    expect(stats.cacheHit).not.toBe(0);
    // 200 output / 2000ms
    expect(stats.speed).toBeCloseTo(100, 6);
  });

  it("上下文占量取最近一次请求，并给出窗口百分比", () => {
    const messages = [
      message({ created: 1000, completed: 2000, tokens: usage(1000, 100, 100, 0) }),
      message({ created: 3000, completed: 4000, tokens: usage(5000, 200, 3000, 200) }),
    ];

    const stats = sessionMetrics(messages, { now: 5000, contextLimit: 20_000 });

    // 最近一次请求的提示词 5000 + 3000 + 200，不是两条累加的 9400
    expect(stats.context.used).toBe(8200);
    expect(stats.context.limit).toBe(20_000);
    expect(stats.context.ratio).toBeCloseTo(0.41, 6);
  });

  it("有 step-finish 时上下文取该步真实提示词，避免消息级累加放大", () => {
    const messages = [
      message({
        created: 1000,
        completed: 4000,
        // 消息级 tokens 是两步累加
        tokens: usage(3000, 400, 2000, 0),
        parts: [
          { id: "p1", type: "text", text: "第一步" },
          { id: "s1", type: "step-finish", tokens: usage(1000, 200, 500, 0) },
          { id: "p2", type: "text", text: "第二步" },
          { id: "s2", type: "step-finish", tokens: usage(2000, 200, 1500, 0) },
        ],
      }),
    ];

    const stats = sessionMetrics(messages, { now: 5000, contextLimit: 100_000 });

    expect(stats.context.used).toBe(3500);
    expect(stats.totals.output).toBe(400);
  });
});

describe("sessionMetrics：流式进行中未 idle 也能出数", () => {
  it("正在跑的回合按已流出字符估算，持续非零", () => {
    const messages = [
      message({ created: 1000, completed: 2000, tokens: usage(1000, 100, 0, 0) }),
      // 本轮还在流：没有 completed，也没有 tokens
      message({
        created: 3000,
        completed: null,
        parts: [{ id: "t1", type: "text", text: "这是一段正在流式输出的正文内容" }],
      }),
    ];

    const stats = sessionMetrics(messages, { now: 4000 });

    expect(stats.streaming).toBe(true);
    expect(stats.live).toBe(true);
    expect(stats.hasUsage).toBe(true);
    expect(stats.totals.output).toBeGreaterThan(100);
    expect(stats.speed).not.toBeNull();
    expect(stats.speed).toBeGreaterThan(0);
    // 上下文仍来自上一条已完成的请求，不会因为正在流就掉成 0
    expect(stats.context.used).toBe(1000);
  });

  it("估算只算最后一段 step-finish 之后的内容，不与真实 usage 重复计", () => {
    const messages = [
      message({
        created: 1000,
        completed: null,
        tokens: usage(1000, 100, 0, 0),
        parts: [
          { id: "t1", type: "text", text: "已经统计进 usage 的正文内容很长很长" },
          { id: "s1", type: "step-finish", tokens: usage(1000, 100, 0, 0) },
          { id: "t2", type: "text", text: "第二轮正在流式输出" },
        ],
      }),
    ];

    const stats = sessionMetrics(messages, { now: 3000 });

    // 真实 100 + 尾部估算（8 个汉字）
    expect(stats.totals.output).toBe(100 + estimateTokens("第二轮正在流式输出"));
    expect(stats.live).toBe(true);
  });

  it("真实 usage 一旦落库就优先于估算", () => {
    const messages = [
      message({
        created: 1000,
        completed: 2000,
        tokens: usage(1000, 500, 0, 0),
        parts: [{ id: "t1", type: "text", text: "短" }],
      }),
    ];

    const stats = sessionMetrics(messages, { now: 3000 });

    expect(stats.totals.output).toBe(500);
    expect(stats.live).toBe(false);
  });
});

describe("估算与格式化", () => {
  it("CJK 按字、ASCII 按 4 字符估算", () => {
    expect(estimateTokens("上下文")).toBe(3);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcdefgh")).toBe(2);
    expect(estimateTokens("")).toBe(0);
  });

  it("token 数按 K/M 缩写", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1500)).toBe("1.5K");
    expect(formatTokens(2_400_000)).toBe("2.4M");
  });
});
