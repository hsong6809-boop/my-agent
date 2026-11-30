const {
  STARTUP_PHASES,
  StartupCoordinator,
} = require("../../src/main/startup-coordinator");

const OPTIONAL_PHASE = "remote.optional";

function makeCoordinator(handlers, options = {}) {
  const timers = [];
  let attemptCounter = 0;
  const coordinator = new StartupCoordinator({
    phaseHandlers: handlers,
    projectId: options.projectId ?? null,
    watchdogTimeoutMs: options.watchdogTimeoutMs ?? 1_000,
    createAttemptId: () => `attempt-${++attemptCounter}`,
    now: options.now ?? (() => 0),
    setTimer: (callback, delayMs) => {
      const timer = { callback, delayMs };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      const index = timers.indexOf(timer);
      if (index >= 0) timers.splice(index, 1);
    },
    onEvent: options.onEvent ?? (() => {}),
  });
  return { coordinator, timers };
}

function fullHandlers(overrides = {}, calls = []) {
  const handlers = {};
  for (const phase of STARTUP_PHASES) {
    if (overrides[phase] === undefined) {
      handlers[phase] = (context) => {
        calls.push(phase);
        return context;
      };
    } else {
      handlers[phase] = (context) => {
        calls.push(phase);
        return overrides[phase](context);
      };
    }
  }
  return handlers;
}

function phaseStatuses(snapshot) {
  return Object.fromEntries(snapshot.phases.map((phase) => [phase.phase, phase.status]));
}

describe("StartupCoordinator", () => {
  it("rejects invalid construction options and missing required handlers", () => {
    expect(() => new StartupCoordinator({ phaseHandlers: null })).toThrow(/phaseHandlers/);
    expect(() => new StartupCoordinator({ phaseHandlers: "nope" })).toThrow(/phaseHandlers/);
    expect(() => new StartupCoordinator({ phaseHandlers: {}, watchdogTimeoutMs: 0 })).toThrow(/watchdogTimeoutMs/);
    expect(() => new StartupCoordinator({ phaseHandlers: {}, watchdogTimeoutMs: Number.NaN })).toThrow(/watchdogTimeoutMs/);
    expect(() => new StartupCoordinator({ phaseHandlers: { "local.bootstrap": () => {} } })).toThrow(/缺少阶段 handler/);
  });

  it("runs all phases in order, resolves with a complete snapshot and clears the watchdog", async () => {
    const calls = [];
    const events = [];
    const { coordinator, timers } = makeCoordinator(fullHandlers({}, calls), { onEvent: (event) => events.push(event) });
    const result = await coordinator.start("project-1");

    expect(calls).toEqual(STARTUP_PHASES);
    expect(result.status).toBe("succeeded");
    expect(result.attemptId).toBe("attempt-1");
    expect(result.projectId).toBe("project-1");
    expect(phaseStatuses(result)).toEqual(Object.fromEntries(STARTUP_PHASES.map((phase) => [phase, "succeeded"])));
    expect(result.error).toBeNull();
    expect(result.startedAt).toBe(0);
    expect(result.deadlineAt).toBe(result.startedAt + 1_000);

    // 每个阶段先发 running 再发终态，共 2 * N 个事件。
    expect(events.length).toBe(STARTUP_PHASES.length * 2);
    expect(events.every((event) => event.type === "app.startup" && event.properties.attemptId === "attempt-1")).toBe(true);
    expect(events.map((event) => event.properties.phase)).toEqual(STARTUP_PHASES.flatMap((phase) => [phase, phase]));
    expect(events.map((event) => event.properties.seq)).toEqual(events.map((_, index) => index + 1));
    expect(events.at(-1).properties.status).toBe("succeeded");

    const snapshot = coordinator.getSnapshot();
    expect(snapshot.status).toBe("succeeded");
    expect(snapshot.seq).toBe(STARTUP_PHASES.length * 2);
    expect(timers).toEqual([]);
  });

  it("passes attempt context, project id and abort signal to each handler", async () => {
    const contexts = [];
    const { coordinator } = makeCoordinator(fullHandlers({
      "engine.start": (context) => {
        contexts.push(context);
        return null;
      },
    }));
    await coordinator.start("project-9");
    expect(contexts).toEqual([
      { attemptId: "attempt-1", projectId: "project-9", phase: "engine.start", signal: expect.any(AbortSignal) },
    ]);
    expect(contexts[0].signal.aborted).toBe(false);
  });

  it("treats a missing optional phase handler as skipped", async () => {
    const handlers = fullHandlers();
    delete handlers[OPTIONAL_PHASE];
    const { coordinator } = makeCoordinator(handlers);
    const result = await coordinator.start();
    expect(phaseStatuses(result)[OPTIONAL_PHASE]).toBe("skipped");
    expect(result.status).toBe("succeeded");
  });

  it("degrades degradable phase failures and keeps starting later phases", async () => {
    const signals = [];
    const { coordinator } = makeCoordinator(fullHandlers({
      [OPTIONAL_PHASE]: (context) => {
        signals.push(context.signal);
        throw Object.assign(new Error("mdns offline"), { code: "MDNS_OFFLINE", retryable: true });
      },
    }));
    const result = await coordinator.start("project-1");
    expect(result.status).toBe("succeeded");
    expect(phaseStatuses(result)[OPTIONAL_PHASE]).toBe("degraded");
    const degraded = result.phases.find((phase) => phase.phase === OPTIONAL_PHASE);
    expect(degraded.error).toMatchObject({ code: "MDNS_OFFLINE", message: "mdns offline", retryable: true });
    expect(signals.at(-1).aborted).toBe(false);
  });

  it("fails on a blocking phase error with normalized error info and aborts the attempt", async () => {
    const { coordinator } = makeCoordinator(fullHandlers({
      "engine.contract": () => {
        throw Object.assign(new Error("contract mismatch"), { code: "CONTRACT_MISMATCH", retryable: false });
      },
    }));
    await expect(coordinator.start("project-1")).rejects.toMatchObject({
      code: "CONTRACT_MISMATCH",
      message: "contract mismatch",
      retryable: false,
    });

    const snapshot = coordinator.getSnapshot();
    expect(snapshot.status).toBe("failed");
    expect(snapshot.phase).toBe("engine.contract");
    expect(snapshot.error).toMatchObject({ code: "CONTRACT_MISMATCH", retryable: false });
    expect(phaseStatuses(snapshot)).toMatchObject({
      "local.bootstrap": "succeeded",
      "engine.start": "succeeded",
      "engine.contract": "failed",
      "services.native": "pending",
    });
  });

  it("rejects invalid handler results", async () => {
    const invalid = makeCoordinator(fullHandlers({ "workspace.projects": () => ({ status: "skipped" }) }));
    await expect(invalid.coordinator.start()).rejects.toMatchObject({ code: "STARTUP_PHASE_NOT_OPTIONAL" });

    const garbage = makeCoordinator(fullHandlers({ "workspace.projects": () => 42 }));
    await expect(garbage.coordinator.start()).rejects.toMatchObject({ code: "STARTUP_PHASE_INVALID_RESULT" });

    const degraded = makeCoordinator(fullHandlers({ "engine.start": () => ({ status: "degraded" }) }));
    await expect(degraded.coordinator.start()).rejects.toMatchObject({ code: "STARTUP_DEGRADATION_NOT_ALLOWED" });
  });

  it("fails via the watchdog when a phase never completes", async () => {
    const signals = [];
    const { coordinator, timers } = makeCoordinator(fullHandlers({
      "engine.start": (context) => {
        signals.push(context.signal);
        return new Promise(() => {});
      },
    }), { watchdogTimeoutMs: 5_000 });
    const pending = coordinator.start("project-1");
    expect(timers).toHaveLength(1);
    expect(timers[0].delayMs).toBe(5_000);

    // 等待 #run 真正进入挂起的 engine.start handler，避免 watchdog 提前命中 local.bootstrap。
    await new Promise((resolve) => {
      const poll = () => (signals.length ? resolve() : setImmediate(poll));
      poll();
    });

    timers[0].callback();
    await expect(pending).rejects.toMatchObject({
      code: "STARTUP_WATCHDOG_TIMEOUT",
      retryable: true,
    });
    expect(coordinator.getSnapshot().status).toBe("failed");
    expect(signals[0].aborted).toBe(true);
    expect(timers).toEqual([]);
  });

  it("dedupes concurrent starts for the same project", async () => {
    const { coordinator } = makeCoordinator(fullHandlers({
      "local.bootstrap": () => new Promise(() => {}),
    }));
    const first = coordinator.start("project-1");
    const second = coordinator.start("project-1");
    expect(second).toBe(first);
    const third = coordinator.start();
    expect(third).toBe(first);
  });

  it("rejects the previous attempt as superseded when a different project starts", async () => {
    const signals = [];
    const { coordinator } = makeCoordinator(fullHandlers({
      "local.bootstrap": (context) => {
        signals.push(context.signal);
        return new Promise(() => {});
      },
      "workspace.projects": () => null,
    }));
    const first = coordinator.start("project-1");
    const second = coordinator.start("project-2");
    expect(second).not.toBe(first);
    await expect(first).rejects.toMatchObject({
      code: "STARTUP_ATTEMPT_SUPERSEDED",
      retryable: false,
    });
    expect(signals[0].aborted).toBe(true);
    expect(coordinator.getSnapshot().projectId).toBe("project-2");
  });

  it("resumes from the failed phase on retry and preserves earlier phase outcomes", async () => {
    const calls = [];
    let contractAttempts = 0;
    const handlers = fullHandlers({
      "engine.contract": () => {
        contractAttempts += 1;
        if (contractAttempts === 1) throw Object.assign(new Error("flaky"), { code: "CONTRACT_FLAKY" });
        return null;
      },
    }, calls);
    const { coordinator } = makeCoordinator(handlers);

    const first = coordinator.start("project-1");
    await expect(first).rejects.toMatchObject({ code: "CONTRACT_FLAKY" });
    expect(calls.filter((phase) => phase === "local.bootstrap")).toHaveLength(1);

    calls.length = 0;
    const second = coordinator.retry("project-1");
    const result = await second;
    expect(result.attemptId).not.toBe("attempt-1");
    expect(calls[0]).toBe("engine.contract");
    expect(calls).not.toContain("local.bootstrap");
    expect(phaseStatuses(result)["local.bootstrap"]).toBe("succeeded");
    expect(phaseStatuses(result)["engine.start"]).toBe("succeeded");
    expect(result.status).toBe("succeeded");
  });

  it("starts a fresh attempt on retry after success, terminal mismatch or different project", async () => {
    const calls = [];
    const { coordinator } = makeCoordinator(fullHandlers({}, calls));
    await coordinator.start("project-1");

    calls.length = 0;
    await coordinator.retry("project-1");
    expect(calls[0]).toBe("local.bootstrap");

    calls.length = 0;
    await coordinator.retry("project-2");
    expect(calls[0]).toBe("local.bootstrap");
  });

  it("returns defensive snapshot clones", async () => {
    const { coordinator } = makeCoordinator(fullHandlers());
    await coordinator.start("project-1");
    const snapshot = coordinator.getSnapshot();
    snapshot.status = "corrupted";
    snapshot.phases[0].status = "corrupted";
    snapshot.phases[0].error = { code: "x", message: "x", retryable: true };
    const again = coordinator.getSnapshot();
    expect(again.status).toBe("succeeded");
    expect(again.phases[0].status).toBe("succeeded");
    expect(again.phases[0].error).toBeNull();
  });

  it("keeps startup results when the event observer throws", async () => {
    const { coordinator } = makeCoordinator(fullHandlers(), {
      onEvent: () => {
        throw new Error("observer broken");
      },
    });
    const result = await coordinator.start("project-1");
    expect(result.status).toBe("succeeded");
  });
});
