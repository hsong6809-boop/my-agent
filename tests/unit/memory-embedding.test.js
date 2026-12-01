const { EventEmitter } = require("events");
const path = require("path");
const { AppError } = require("../../src/main/lib/errors");
const {
  PROTOCOL,
  DEFAULT_MODEL_ID,
  EmbeddingEngine,
  silentLogger,
} = require("../../src/main/memory/embedding");
const {
  EmbeddingService,
  EmbeddingWorkerClient,
} = require("../../src/main/memory/client");
const { MemoryEmbeddingWorker } = require("../../src/main/memory-worker");

function request(method, params, id = "request-1") {
  return {
    protocol: PROTOCOL.name,
    version: PROTOCOL.version,
    type: "request",
    id,
    method,
    params,
  };
}

function response(id, result) {
  return {
    protocol: PROTOCOL.name,
    version: PROTOCOL.version,
    type: "response",
    id,
    ok: true,
    result,
  };
}

function readyEvent() {
  return {
    protocol: PROTOCOL.name,
    version: PROTOCOL.version,
    type: "event",
    event: "ready",
  };
}

function fakeTransformers(vectors, { initError = null } = {}) {
  const env = {};
  const calls = { pipeline: [], extract: [], dispose: 0 };
  const transformers = {
    env,
    pipeline: async (task, modelId, options) => {
      calls.pipeline.push({ task, modelId, options });
      if (initError) throw initError;
      const extractor = async (texts, options) => {
        calls.extract.push({ texts, options });
        return {
          dims: [vectors.length, vectors[0].length],
          tolist: () => vectors.map((vector) => [...vector]),
        };
      };
      extractor.dispose = async () => {
        calls.dispose += 1;
      };
      return extractor;
    },
  };
  return { transformers, env, calls };
}

class FakeWorker extends EventEmitter {
  constructor({ onMessage = null, autoShutdown = true } = {}) {
    super();
    this.sent = [];
    this.killCalls = 0;
    this.onMessage = onMessage;
    this.autoShutdown = autoShutdown;
  }

  postMessage(message) {
    this.sent.push(message);
    this.onMessage?.(message, this);
    if (message.method === "shutdown" && this.autoShutdown) {
      queueMicrotask(() => this.emit("message", response(message.id, { state: "disposed" })));
      queueMicrotask(() => this.emit("exit", 0, null));
    }
  }

  respond(id, result) {
    this.emit("message", response(id, result));
  }

  kill() {
    this.killCalls += 1;
    this.emit("exit", null, "SIGTERM");
  }
}

class FakePort extends EventEmitter {
  constructor() {
    super();
    this.messages = [];
  }

  postMessage(message) {
    this.messages.push(message);
  }
}

describe("EmbeddingEngine", () => {
  it("uses the multilingual local model by default and produces normalized vectors", async () => {
    const firstVector = Array.from({ length: 384 }, (_, index) => (index === 0 ? 0.6 : index === 1 ? 0.8 : 0));
    const secondVector = Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0));
    const vectors = [firstVector, secondVector];
    const { transformers, env, calls } = fakeTransformers(vectors);
    const engine = new EmbeddingEngine({ loadTransformers: () => transformers, logger: silentLogger });
    const cacheDir = path.resolve("test-model-cache");

    const status = await engine.initialize({ cacheDir });
    expect(status).toMatchObject({
      state: "ready",
      mode: "vector",
      ready: true,
      modelId: DEFAULT_MODEL_ID,
      modelSource: "local",
      dimension: 384,
      allowRemoteModels: false,
      cacheDir,
      localModelPath: cacheDir,
    });
    expect(DEFAULT_MODEL_ID).toBe("Xenova/multilingual-e5-small");
    expect(env.allowRemoteModels).toBe(false);
    expect(env.localModelPath).toBe(cacheDir);
    expect(env.cacheDir).toBe(cacheDir);
    expect(calls.pipeline).toEqual([{
      task: "feature-extraction",
      modelId: DEFAULT_MODEL_ID,
      options: { dtype: "q8" },
    }]);

    const result = await engine.embed(["你好", "hello"], { inputType: "passage" });
    expect(result.vectors).toEqual(vectors);
    expect(calls.extract).toEqual([{
      texts: ["passage: 你好", "passage: hello"],
      options: { pooling: "mean", normalize: true },
    }]);
    expect(await engine.embed([])).toMatchObject({ vectors: [], dimension: 384 });
    await engine.dispose();
    await engine.dispose();
    expect(calls.dispose).toBe(1);
  });

  it("infers dimensions for a configured custom model", async () => {
    const { transformers } = fakeTransformers([[0.1, 0.2, 0.3, 0.4]]);
    const engine = new EmbeddingEngine({ loadTransformers: () => transformers });
    const initialized = await engine.initialize({ modelId: "local/custom", dimension: null });
    expect(initialized.dimension).toBeNull();
    const result = await engine.embed(["custom"]);
    expect(result).toMatchObject({ modelId: "local/custom", dimension: 4 });
    expect(engine.status().dimension).toBe(4);
    await engine.dispose();
  });

  it("exposes lexical state and an AppError when pipeline initialization fails", async () => {
    const { transformers } = fakeTransformers([[1]], { initError: new Error("weights missing") });
    const engine = new EmbeddingEngine({ loadTransformers: () => transformers });
    await expect(engine.initialize()).rejects.toMatchObject({
      name: "AppError",
      code: "EMBEDDING_INIT_FAILED",
      status: 503,
    });
    expect(engine.status()).toMatchObject({
      state: "lexical",
      mode: "lexical",
      ready: false,
      modelSource: "unavailable",
      error: { code: "EMBEDDING_INTERNAL_ERROR", message: "weights missing" },
    });
    await expect(engine.embed(["text"])).rejects.toMatchObject({ code: "EMBEDDING_NOT_READY" });
    await engine.dispose();
  });

  it("rejects invalid input before invoking the pipeline", async () => {
    const { transformers, calls } = fakeTransformers([[1]]);
    const engine = new EmbeddingEngine({ loadTransformers: () => transformers });
    await engine.initialize();
    await expect(engine.embed(["ok", 42])).rejects.toMatchObject({
      code: "EMBEDDING_INVALID_TEXTS",
      status: 400,
    });
    expect(calls.extract).toHaveLength(0);
    await engine.dispose();
  });
});

describe("MemoryEmbeddingWorker protocol", () => {
  it("starts, initializes, embeds, reports status, and disposes on shutdown", async () => {
    const calls = [];
    const engine = {
      initialize: async (options) => {
        calls.push(["initialize", options]);
        return { state: "ready", ready: true, modelId: options.modelId };
      },
      embed: async (texts, options) => {
        calls.push(["embed", texts, options]);
        return { vectors: texts.map(() => [1, 0]), dimension: 2 };
      },
      status: () => ({ state: "ready", ready: true }),
      dispose: async () => {
        calls.push(["dispose"]);
        return { state: "disposed", ready: false };
      },
    };
    const port = new FakePort();
    const worker = new MemoryEmbeddingWorker({ engine, port });
    await worker.start();
    expect(port.messages[0]).toMatchObject({ type: "event", event: "ready" });

    await worker.handle(request("initialize", { options: { modelId: "local/test" } }, "init-id"));
    await worker.handle(request("embed", { texts: ["a", "b"], options: { inputType: "query" } }, "embed-id"));
    await worker.handle(request("status", {}, "status-id"));
    await worker.handle(request("shutdown", {}, "shutdown-id"));

    expect(port.messages.slice(1)).toEqual([
      response("init-id", { state: "ready", ready: true, modelId: "local/test" }),
      response("embed-id", { vectors: [[1, 0], [1, 0]], dimension: 2 }),
      response("status-id", { state: "ready", ready: true }),
      response("shutdown-id", { state: "disposed", ready: false }),
    ]);
    expect(calls).toEqual([
      ["initialize", { modelId: "local/test" }],
      ["embed", ["a", "b"], { inputType: "query" }],
      ["dispose"],
    ]);

    await worker.handle(request("status", {}, "late-id"));
    expect(port.messages.at(-1)).toMatchObject({
      id: "late-id",
      ok: false,
      error: { code: "EMBEDDING_WORKER_CLOSING" },
    });
  });

  it("returns correlated protocol errors without throwing", async () => {
    const port = new FakePort();
    const worker = new MemoryEmbeddingWorker({
      port,
      engine: {
        initialize: async () => { throw new AppError("EMBEDDING_INIT_FAILED", "missing model", { status: 503 }); },
      },
    });
    await worker.handle(request("initialize", {}, "failed-id"));
    expect(port.messages[0]).toMatchObject({
      id: "failed-id",
      ok: false,
      error: { code: "EMBEDDING_INIT_FAILED", message: "missing model", status: 503 },
    });
    await worker.handle(request("unknown", {}, "unknown-id"));
    expect(port.messages[1]).toMatchObject({
      id: "unknown-id",
      ok: false,
      error: { code: "EMBEDDING_UNKNOWN_METHOD" },
    });
  });
});

describe("EmbeddingWorkerClient", () => {
  it("starts a fake worker and correlates out-of-order responses by request ID", async () => {
    const worker = new FakeWorker({
      onMessage: (message, child) => {
        if (message.method === "initialize") {
          queueMicrotask(() => child.respond(message.id, {
            state: "ready",
            ready: true,
            modelId: DEFAULT_MODEL_ID,
            dimension: 384,
          }));
        }
      },
    });
    const client = new EmbeddingWorkerClient({ workerFactory: () => worker, requestTimeoutMs: 500 });
    const starting = client.start();
    expect(client.snapshot().processState).toBe("starting");
    worker.emit("message", readyEvent());
    await starting;
    await client.initialize();

    const first = client.embed(["first"]);
    const second = client.embed(["second"]);
    const firstId = worker.sent.at(-2).id;
    const secondId = worker.sent.at(-1).id;
    expect(firstId).not.toBe(secondId);
    let firstSettled = false;
    void first.then(() => { firstSettled = true; });

    worker.respond(secondId, { vectors: [[0, 1]], dimension: 2 });
    await expect(second).resolves.toEqual({ vectors: [[0, 1]], dimension: 2 });
    expect(firstSettled).toBe(false);
    worker.respond(firstId, { vectors: [[1, 0]], dimension: 2 });
    await expect(first).resolves.toEqual({ vectors: [[1, 0]], dimension: 2 });
    expect(client.pendingCount).toBe(0);

    await client.shutdown();
    expect(worker.sent.at(-1).method).toBe("shutdown");
    expect(worker.killCalls).toBe(0);
    expect(client.snapshot()).toMatchObject({
      processState: "stopped",
      mode: "lexical",
      ready: false,
      workerAlive: false,
      error: null,
    });
  });

  it("times out startup and requests without leaving pending entries", async () => {
    const worker = new FakeWorker({ autoShutdown: false });
    const client = new EmbeddingWorkerClient({
      workerFactory: () => worker,
      startupTimeoutMs: 10,
      requestTimeoutMs: 10,
      shutdownTimeoutMs: 10,
    });
    await expect(client.start()).rejects.toMatchObject({ code: "EMBEDDING_START_TIMEOUT" });
    expect(worker.killCalls).toBe(1);
    await client.shutdown();

    const readyWorker = new FakeWorker({ autoShutdown: false });
    const readyClient = new EmbeddingWorkerClient({
      workerFactory: () => readyWorker,
      requestTimeoutMs: 10,
      shutdownTimeoutMs: 10,
    });
    const starting = readyClient.start();
    readyWorker.emit("message", readyEvent());
    await starting;
    await expect(readyClient.request("status")).rejects.toMatchObject({
      code: "EMBEDDING_REQUEST_TIMEOUT",
      status: 408,
    });
    expect(readyClient.pendingCount).toBe(0);
    await readyClient.shutdown();
    expect(readyWorker.killCalls).toBe(1);
  });

  it("rejects pending requests when the worker exits", async () => {
    const worker = new FakeWorker({ autoShutdown: false });
    const client = new EmbeddingWorkerClient({ workerFactory: () => worker, requestTimeoutMs: 1000 });
    const starting = client.start();
    worker.emit("message", readyEvent());
    await starting;
    const pending = client.request("status");
    const assertion = expect(pending).rejects.toMatchObject({ code: "EMBEDDING_WORKER_EXIT" });
    worker.emit("exit", 2, null);
    await assertion;
    expect(client.pendingCount).toBe(0);
    expect(client.snapshot()).toMatchObject({
      state: "failed",
      processState: "failed",
      mode: "lexical",
      ready: false,
      workerAlive: false,
    });
    await client.shutdown();
  });

  it("rehydrates worker AppErrors and supports the utilityProcess abstraction", async () => {
    const worker = new FakeWorker({
      onMessage: (message, child) => {
        if (message.method === "initialize") {
          queueMicrotask(() => child.emit("message", {
            protocol: PROTOCOL.name,
            version: PROTOCOL.version,
            type: "response",
            id: message.id,
            ok: false,
            error: { code: "EMBEDDING_INIT_FAILED", message: "missing weights", status: 503 },
          }));
        }
      },
    });
    const forkCalls = [];
    const utilityProcessImpl = {
      fork: (...args) => {
        forkCalls.push(args);
        return worker;
      },
    };
    const client = new EmbeddingWorkerClient({
      backend: "utilityProcess",
      utilityProcessImpl,
      shutdownTimeoutMs: 10,
    });
    const starting = client.start();
    worker.emit("message", readyEvent());
    await starting;
    await expect(client.initialize()).rejects.toMatchObject({
      name: "AppError",
      code: "EMBEDDING_INIT_FAILED",
      message: "missing weights",
      status: 503,
    });
    expect(forkCalls[0][0]).toMatch(/memory-worker\.js$/);
    expect(forkCalls[0][2]).toMatchObject({ serviceName: "Lian code Memory Embedding" });
    await client.shutdown();
  });
});

describe("EmbeddingService lexical fallback", () => {
  it("does not reject startup or embedding when model initialization fails", async () => {
    const client = {
      start: vi.fn(async () => {}),
      initialize: vi.fn(async () => { throw new AppError("EMBEDDING_INIT_FAILED", "weights missing", { status: 503 }); }),
      embed: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    const service = new EmbeddingService({ client, logger: silentLogger });
    const status = await service.start();
    expect(status).toMatchObject({
      state: "lexical",
      mode: "lexical",
      ready: false,
      fallback: true,
      modelId: DEFAULT_MODEL_ID,
      modelSource: "unavailable",
    });
    expect(status.reason).toContain("weights missing");
    await expect(service.embed(["memory"])).resolves.toMatchObject({
      mode: "lexical",
      vectors: null,
      reason: expect.stringContaining("lexical"),
    });
    expect(client.embed).not.toHaveBeenCalled();
    expect(client.shutdown).toHaveBeenCalledTimes(1);
  });

  it("returns vectors when ready and preserves optional E5 input prefixes", async () => {
    const client = {
      start: vi.fn(async () => {}),
      initialize: vi.fn(async () => ({ state: "ready", ready: true, dimension: 3, modelSource: "local" })),
      embed: vi.fn(async (texts, options) => ({
        vectors: texts.map((text) => [text.length, 0, 0]),
        dimension: 3,
        modelId: DEFAULT_MODEL_ID,
        inputType: options.inputType,
      })),
      shutdown: vi.fn(async () => {}),
    };
    const service = new EmbeddingService({ client, dimension: 3, logger: silentLogger });
    await service.start();
    await expect(service.embed(["query"], { inputType: "query" })).resolves.toEqual({
      mode: "vector",
      vectors: [[5, 0, 0]],
      dimension: 3,
      modelId: DEFAULT_MODEL_ID,
      inputType: "query",
    });
    expect(service.status()).toMatchObject({ state: "ready", mode: "vector", fallback: false, dimension: 3 });
    await service.shutdown();
  });

  it("degrades to lexical after an embedding request failure", async () => {
    const client = {
      start: vi.fn(async () => {}),
      initialize: vi.fn(async () => ({ state: "ready", ready: true, dimension: 384 })),
      embed: vi.fn(async () => { throw new AppError("EMBEDDING_REQUEST_TIMEOUT", "timed out", { status: 408 }); }),
      shutdown: vi.fn(async () => {}),
    };
    const service = new EmbeddingService({ client, logger: silentLogger });
    await service.start();
    const result = await service.embed(["memory"]);
    expect(result).toMatchObject({ mode: "lexical", vectors: null, error: { code: "EMBEDDING_REQUEST_TIMEOUT" } });
    expect(service.status()).toMatchObject({ state: "lexical", fallback: true, ready: false });
    expect(client.shutdown).toHaveBeenCalledTimes(1);
  });

  it("reflects an unexpected worker exit in synchronous status", async () => {
    const client = {
      start: vi.fn(async () => {}),
      initialize: vi.fn(async () => ({ state: "ready", ready: true, dimension: 384 })),
      embed: vi.fn(),
      shutdown: vi.fn(async () => {}),
      snapshot: () => ({
        workerAlive: false,
        error: { code: "EMBEDDING_WORKER_EXIT", message: "worker exited", status: 503 },
      }),
    };
    const service = new EmbeddingService({ client, logger: silentLogger });
    await service.start();
    expect(service.status()).toMatchObject({
      state: "lexical",
      mode: "lexical",
      ready: false,
      fallback: true,
      modelSource: "unavailable",
      error: { code: "EMBEDDING_WORKER_EXIT" },
    });
  });

  it("does not spawn a worker when embedding is disabled", async () => {
    const client = {
      start: vi.fn(),
      initialize: vi.fn(),
      embed: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    const service = new EmbeddingService({ enabled: false, client, logger: silentLogger });
    expect(service.status()).toMatchObject({ state: "disabled", mode: "unavailable", fallback: false });
    await service.start();
    await expect(service.embed(["memory"])).resolves.toMatchObject({ mode: "unavailable", vectors: null });
    expect(client.start).not.toHaveBeenCalled();
    expect(client.initialize).not.toHaveBeenCalled();
    expect(client.embed).not.toHaveBeenCalled();
  });
});
