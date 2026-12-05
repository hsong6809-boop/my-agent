import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefinition } from "../../src/main/chains/models";
import { ChainStore } from "../../src/main/chains/store";
import { ChainRunner } from "../../src/main/chains/runner";

const tempDirs = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function tempStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chain-runner-"));
  tempDirs.push(directory);
  return new ChainStore({ filePath: path.join(directory, "chains.json"), logger: { error() {} } });
}

function node(id, dependsOn = [], overrides = {}) {
  return {
    id,
    name: id,
    type: "processor",
    config: {},
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    dependsOn,
    timeout: 1_000,
    retries: 0,
    permissions: [],
    position: { x: 0, y: 0 },
    ...overrides,
  };
}

function definition(nodes, edges = [], overrides = {}) {
  return createDefinition({ name: "运行测试", nodes, edges, ...overrides });
}

function registry(execute) {
  return new Map(["agent", "script", "processor", "tool", "retrieval", "map", "input", "human", "subchain", "validator"].map((type) => [type, { execute }]));
}

function errorCode(action) {
  try {
    action();
  } catch (error) {
    return error.code;
  }
  throw new Error("expected action to throw");
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(check, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(check(), `condition not met within ${timeoutMs}ms`).toBe(true);
}

function waitForStatus(runner, runId, status) {
  return waitFor(() => runner.getRun(runId)?.status === status);
}

describe("ChainRunner scheduling", () => {
  it("executes serial/parallel nodes with a concurrency cap and aggregates usage/artifacts/events", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([
      node("root"),
      node("a", ["root"]),
      node("b", ["root"]),
      node("merge", ["a", "b"]),
    ], [], { maxParallel: 2 }) });
    let active = 0;
    let maxActive = 0;
    const calls = [];
    const events = [];
    const execute = async (current, input) => {
      calls.push(current.id);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, current.id === "a" || current.id === "b" ? 20 : 1));
        if (current.id === "root") return { output: { value: 1 }, usage: { inputTokens: 1, outputTokens: 1 } };
        if (current.id === "a") return { output: { value: 2 }, usage: { inputTokens: 2, outputTokens: 1 }, artifacts: [{ name: "a.txt", content: "a" }] };
        if (current.id === "b") return { output: { value: 3 }, usage: { inputTokens: 3, outputTokens: 1 }, artifacts: [{ name: "b.txt", content: "b" }] };
        return { output: { total: input.a.value + input.b.value }, usage: { inputTokens: 4, outputTokens: 1 } };
      } finally {
        active -= 1;
      }
    };
    const runner = new ChainRunner({ store, executors: registry(execute), onEvent: (event) => events.push(event) });
    const run = runner.start({ draftId: draft.id, input: {} });
    expect(run.status).toBe("running");
    await waitForStatus(runner, run.id, "succeeded");
    const finished = runner.getRun(run.id);
    expect(maxActive).toBe(2);
    expect(calls[0]).toBe("root");
    expect(calls.at(-1)).toBe("merge");
    expect(finished.output).toEqual({ total: 5 });
    expect(finished.usage.totalTokens).toBe(14);
    expect(finished.artifacts.map((artifact) => artifact.name)).toEqual(["a.txt", "b.txt"]);
    expect(events.length).toBeGreaterThan(3);
    expect(events.every((event) => event.type === "chain.run.updated" && event.run.id === run.id)).toBe(true);
  });

  it("aborts parallel nodes when a waiting node is rejected", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([
      node("root"),
      node("wait", ["root"], { type: "human" }),
      node("side", ["root"]),
    ], [], { maxParallel: 2 }) });
    let sideAborted = false;
    let sideFinished = false;
    const runner = new ChainRunner({ store, executors: registry(async (current, input, context, signal) => {
      if (current.id === "wait") return { status: "waiting_input", waiting: { kind: "input", title: "确认" } };
      if (current.id === "side") {
        await new Promise((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => { sideAborted = true; resolve(); }, { once: true });
        });
        if (signal.aborted) throw Object.assign(new Error("已中止"), { code: "ABORTED" });
        sideFinished = true;
        return { output: { side: true } };
      }
      return { output: { ok: true } };
    }) });
    const run = runner.start({ draftId: draft.id, input: {} });
    await waitFor(() => runner.getRun(run.id)?.nodeRuns.side?.status === "running");
    await waitForStatus(runner, run.id, "waiting_input");

    runner.rejectWaitingNode(run.id, "wait", "不需要这个结果");

    await waitFor(() => sideAborted);
    const finished = runner.getRun(run.id);
    expect(finished.status).toBe("failed");
    expect(finished.error.code).toBe("USER_REJECTED");
    expect(finished.nodeRuns.wait.status).toBe("failed");
    expect(finished.nodeRuns.side.status).toBe("pending");
    expect(sideFinished).toBe(false);
  });

  it("takes only matching structured condition branches", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([node("root"), node("yes"), node("no"), node("join")], [
      { id: "yes-edge", from: "root", to: "yes", kind: "condition", condition: { field: "approved", op: "eq", value: true } },
      { id: "no-edge", from: "root", to: "no", kind: "condition", condition: { field: "approved", op: "eq", value: false } },
      { id: "yes-join", from: "yes", to: "join", kind: "condition", condition: { field: "branch", op: "exists" } },
      { id: "no-join", from: "no", to: "join", kind: "condition", condition: { field: "branch", op: "exists" } },
    ]) });
    const calls = [];
    const runner = new ChainRunner({ store, executors: registry(async (current) => {
      calls.push(current.id);
      if (current.id === "root") return { output: { approved: true } };
      if (current.id === "join") return { output: { merged: true } };
      return { output: { branch: current.id } };
    }) });
    const run = runner.start({ draftId: draft.id });
    await waitForStatus(runner, run.id, "succeeded");
    const finished = runner.getRun(run.id);
    expect(calls).toEqual(["root", "yes", "join"]);
    expect(finished.nodeRuns.no.status).toBe("skipped");
    expect(finished.nodeRuns.join.status).toBe("succeeded");
    expect(finished.edgeRuns["yes-edge"].status).toBe("taken");
    expect(finished.edgeRuns["no-edge"].status).toBe("skipped");
    expect(finished.output).toEqual({ merged: true });
  });

  it("joins ordinary depends edges when the other branch was skipped", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([node("root"), node("yes"), node("no"), node("join", ["yes", "no"])], [
      { id: "yes-edge", from: "root", to: "yes", kind: "condition", condition: { field: "approved", op: "eq", value: true } },
      { id: "no-edge", from: "root", to: "no", kind: "condition", condition: { field: "approved", op: "eq", value: false } },
      { id: "yes-join", from: "yes", to: "join", kind: "depends" },
      { id: "no-join", from: "no", to: "join", kind: "depends" },
    ]) });
    const runner = new ChainRunner({ store, executors: registry(async (current) => {
      if (current.id === "root") return { output: { approved: true } };
      if (current.id === "join") return { output: { merged: true } };
      return { output: { branch: current.id } };
    }) });
    const run = runner.start({ draftId: draft.id });
    await waitForStatus(runner, run.id, "succeeded");
    const finished = runner.getRun(run.id);
    expect(finished.nodeRuns.no.status).toBe("skipped");
    expect(finished.nodeRuns.join.status).toBe("succeeded");
    expect(finished.output).toEqual({ merged: true });
  });

  it("resets the Loop target and its non-Loop descendants until the exit condition is false", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([
      node("counter"),
      node("work", ["counter"]),
      node("check", ["work"]),
    ], [
      { id: "repeat", from: "check", to: "counter", kind: "loop", condition: { field: "continue", op: "eq", value: true }, maxIterations: 3 },
    ]) });
    let count = 0;
    const runner = new ChainRunner({ store, executors: registry(async (current, input) => {
      if (current.id === "counter") return { output: { count: ++count } };
      if (current.id === "work") return { output: { count: input.count } };
      return { output: { continue: input.count < 3 } };
    }) });
    const run = runner.start({ draftId: draft.id });
    await waitForStatus(runner, run.id, "succeeded");
    const finished = runner.getRun(run.id);
    expect(count).toBe(3);
    expect(finished.loopCounts.repeat).toBe(2);
    expect(finished.nodeRuns.counter.attempt).toBe(3);
    expect(finished.edgeRuns.repeat.conditionResult).toBe(false);
    expect(finished.output).toEqual({ continue: false });
  });

  it("fails safely when a Loop remains true at maxIterations", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([
      node("counter"),
      node("check", ["counter"]),
    ], [
      { id: "repeat", from: "check", to: "counter", kind: "loop", condition: { field: "continue", op: "truthy" }, maxIterations: 2 },
    ]) });
    let count = 0;
    const runner = new ChainRunner({ store, executors: registry(async (current) => ({
      output: current.id === "counter" ? { count: ++count } : { continue: true },
    })) });
    const run = runner.start({ draftId: draft.id });
    await waitForStatus(runner, run.id, "failed");
    expect(count).toBe(3);
    expect(runner.getRun(run.id).error.code).toBe("LOOP_LIMIT_EXCEEDED");
    expect(runner.getRun(run.id).loopCounts.repeat).toBe(2);
  });

  it("pauses without aborting in-flight work, resumes, and cancels with AbortController", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([node("root"), node("next", ["root"])]) });
    const started = deferred();
    const release = deferred();
    let signal;
    const runner = new ChainRunner({ store, executors: registry(async (current, _input, _context, currentSignal) => {
      if (current.id === "root") {
        signal = currentSignal;
        started.resolve();
        await release.promise;
      }
      return { output: { ok: true } };
    }) });
    const run = runner.start({ draftId: draft.id });
    await started.promise;
    runner.pause(run.id);
    release.resolve();
    await waitFor(() => runner.getRun(run.id).nodeRuns.root.status === "succeeded");
    expect(runner.getRun(run.id).status).toBe("paused");
    expect(runner.getRun(run.id).nodeRuns.next.status).toBe("pending");
    expect(signal.aborted).toBe(false);
    runner.resume(run.id);
    await waitForStatus(runner, run.id, "succeeded");

    const cancelStarted = deferred();
    let cancelSignal;
    const cancelRunner = new ChainRunner({ store, executors: registry(async (_current, _input, _context, currentSignal) => {
      cancelSignal = currentSignal;
      cancelStarted.resolve();
      await new Promise(() => {});
      return { output: {} };
    }) });
    const cancelled = cancelRunner.start({ draftId: draft.id });
    await cancelStarted.promise;
    cancelRunner.cancel(cancelled.id);
    await waitForStatus(cancelRunner, cancelled.id, "cancelled");
    expect(cancelSignal.aborted).toBe(true);
  });

  it.each([
    ["human", "waiting_input"],
    ["input", "waiting_input"],
    ["processor", "waiting_permission"],
  ])("resumes a %s node after respond", async (type, waitingStatus) => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([
      node("wait", [], { type }),
      node("deliver", ["wait"]),
    ]) });
    const runner = new ChainRunner({ store, executors: registry(async (current) => {
      if (current.id === "wait") return { status: waitingStatus, output: {}, waiting: { prompt: "请确认" } };
      return { output: { approved: true } };
    }) });
    const run = runner.start({ draftId: draft.id });
    await waitForStatus(runner, run.id, waitingStatus);
    expect(runner.getRun(run.id).waitingNodeId).toBe("wait");
    runner.respond(run.id, "wait", { approved: true });
    await waitForStatus(runner, run.id, "succeeded");
    expect(runner.getRun(run.id).nodeRuns.wait.output).toEqual({ approved: true });
    expect(runner.getRun(run.id).nodeRuns.deliver.status).toBe("succeeded");
  });

  it("retries a failed node and resets/re-executes its downstream branch", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([
      node("root"),
      node("a", ["root"]),
      node("b", ["a"]),
      node("merge", ["b"]),
    ]) });
    let fail = true;
    const calls = [];
    const runner = new ChainRunner({ store, executors: registry(async (current) => {
      calls.push(current.id);
      if (current.id === "a" && fail) throw Object.assign(new Error("temporary"), { code: "TEMPORARY" });
      return { output: { ok: true } };
    }) });
    const run = runner.start({ draftId: draft.id });
    await waitForStatus(runner, run.id, "failed");
    expect(runner.getRun(run.id).nodeRuns.b.status).toBe("pending");
    fail = false;
    runner.retry(run.id, "a");
    await waitForStatus(runner, run.id, "succeeded");
    const finished = runner.getRun(run.id);
    expect(finished.nodeRuns.a.attempt).toBe(2);
    expect(finished.nodeRuns.b.status).toBe("succeeded");
    expect(finished.nodeRuns.merge.status).toBe("succeeded");
    expect(calls.filter((id) => id === "a")).toHaveLength(2);
  });

  it("honors automatic retries and per-attempt timeouts", async () => {
    const retryStore = tempStore();
    const retryDraft = retryStore.createDraft({ definition: definition([node("root", [], { retries: 1 })]) });
    let attempts = 0;
    const retryRunner = new ChainRunner({ store: retryStore, executors: registry(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("retry me");
      return { output: { ok: true } };
    }) });
    const retried = retryRunner.start({ draftId: retryDraft.id });
    await waitForStatus(retryRunner, retried.id, "succeeded");
    expect(retryRunner.getRun(retried.id).nodeRuns.root.attempt).toBe(2);

    const timeoutStore = tempStore();
    const timeoutDraft = timeoutStore.createDraft({ definition: definition([node("root", [], { timeout: 10, retries: 1 })]) });
    const timeoutRunner = new ChainRunner({ store: timeoutStore, executors: registry(() => new Promise(() => {})) });
    const timedOut = timeoutRunner.start({ draftId: timeoutDraft.id });
    await waitForStatus(timeoutRunner, timedOut.id, "failed");
    expect(timeoutRunner.getRun(timedOut.id).nodeRuns.root.attempt).toBe(2);
    expect(timeoutRunner.getRun(timedOut.id).error.code).toBe("NODE_TIMEOUT");
  });

  it("fails node and exit outputSchema violations", async () => {
    const nodeStore = tempStore();
    const nodeDraft = nodeStore.createDraft({ definition: definition([
      node("root", [], { outputSchema: { type: "object", required: ["value"] } }),
    ]) });
    const nodeRunner = new ChainRunner({ store: nodeStore, executors: registry(async () => ({ output: { wrong: true } })) });
    const nodeRun = nodeRunner.start({ draftId: nodeDraft.id });
    await waitForStatus(nodeRunner, nodeRun.id, "failed");
    expect(nodeRunner.getRun(nodeRun.id).error.code).toBe("OUTPUT_SCHEMA_FAILED");

    const exitStore = tempStore();
    const exitDraft = exitStore.createDraft({ definition: definition([node("root")], [], {
      outputSchema: { type: "object", required: ["final"] },
    }) });
    const exitRunner = new ChainRunner({ store: exitStore, executors: registry(async () => ({ output: { value: 1 } })) });
    const exitRun = exitRunner.start({ draftId: exitDraft.id });
    await waitForStatus(exitRunner, exitRun.id, "failed");
    expect(exitRunner.getRun(exitRun.id).error.code).toBe("OUTPUT_SCHEMA_FAILED");
  });

  it("stops when the run cost budget is exceeded", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([node("root")], [], { acceptance: { minQualityScore: 0, requireHumanReview: false, maxCostUsd: 0.001 } }) });
    const runner = new ChainRunner({ store, executors: registry(async () => ({ output: { ok: true }, usage: { costUsd: 0.01 } })) });
    const run = runner.start({ draftId: draft.id });
    await waitForStatus(runner, run.id, "failed");
    expect(runner.getRun(run.id).error.code).toBe("CHAIN_BUDGET_EXCEEDED");
  });

  it("keeps the run definition snapshot fixed when the draft changes", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([node("root")]) });
    const runner = new ChainRunner({ store, executors: registry(async () => ({ output: { value: "original" } })) });
    const run = runner.start({ draftId: draft.id });
    store.updateDraft(draft.id, { definition: definition([node("replacement")]) });
    await waitForStatus(runner, run.id, "succeeded");
    expect(runner.getRun(run.id).definitionSnapshot.nodes[0].id).toBe("root");
    expect(runner.getRun(run.id).output).toEqual({ value: "original" });
  });

  it("marks interrupted active runs blocked and resumes them on user command", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([node("root")]) });
    const run = store.createRun({ draftId: draft.id, status: "running", startedAt: new Date().toISOString() });
    store.updateRun(run.id, (current) => {
      current.nodeRuns.root.status = "running";
      current.nodeRuns.root.attempt = 1;
      return current;
    });
    const runner = new ChainRunner({ store, executors: registry(async () => ({ output: { recovered: true } })) });
    expect(runner.getRun(run.id).status).toBe("blocked");
    expect(runner.getRun(run.id).nodeRuns.root.status).toBe("pending");
    runner.resume(run.id);
    await waitForStatus(runner, run.id, "succeeded");
    expect(runner.getRun(run.id).output).toEqual({ recovered: true });
  });

  it("uses test case input and rejects invalid initial input", async () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: definition([node("root")], [], {
      inputSchema: { type: "object", required: ["value"] },
      tests: [{ id: "case-1", name: "标准用例", input: { value: 7 }, expected: { value: 7 } }],
    }) });
    let received;
    const runner = new ChainRunner({ store, executors: registry(async (_current, input) => {
      received = input;
      return { output: input };
    }) });
    expect(errorCode(() => runner.start({ draftId: draft.id, input: {} }))).toBe("CHAIN_INPUT_INVALID");
    const run = runner.start({ draftId: draft.id, mode: "test", testCaseId: "case-1" });
    await waitForStatus(runner, run.id, "succeeded");
    expect(received).toEqual({ value: 7 });
  });
});
