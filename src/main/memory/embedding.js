const os = require("os");
const path = require("path");
const { AppError } = require("../lib/errors");

const PROTOCOL = Object.freeze({
  name: "my-agent.memory-embedding",
  version: 1,
});

const DEFAULT_MODEL_ID = "Xenova/multilingual-e5-small";
const DEFAULT_DIMENSION = 384;
const DEFAULT_DTYPE = "q8";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_INIT_TIMEOUT_MS = 120_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;

const silentLogger = {
  debug(_message, _fields) {},
  info(_message, _fields) {},
  warn(_message, _fields) {},
  error(_message, _fields) {},
};

function getDefaultModelRoot() {
  const { getUserDataDir } = require("../config-store");
  const userDataDir = getUserDataDir();
  if (userDataDir) return path.join(userDataDir, "models", "transformers");
  if (process.env.MY_AGENT_EMBEDDING_MODEL_DIR) {
    return path.resolve(process.env.MY_AGENT_EMBEDDING_MODEL_DIR);
  }
  return path.join(os.tmpdir(), "my-agent", "models", "transformers");
}

function normalizeTexts(texts) {
  if (!Array.isArray(texts) || texts.some((text) => typeof text !== "string")) {
    throw new AppError("EMBEDDING_INVALID_TEXTS", "texts 必须是字符串数组", { status: 400 });
  }
  return [...texts];
}

function errorRecord(err) {
  const error = err instanceof AppError ? err : new AppError("EMBEDDING_INTERNAL_ERROR", String(err?.message ?? err), { status: 500 });
  return {
    name: error.name,
    code: error.code,
    message: error.message,
    status: error.status,
    ...(error.details === undefined ? {} : { details: error.details }),
  };
}

function isProtocolMessage(message) {
  return Boolean(
    message
    && typeof message === "object"
    && message.protocol === PROTOCOL.name
    && message.version === PROTOCOL.version
    && typeof message.type === "string",
  );
}

/** @param {Record<string, any>} [input] */
function normalizeInitOptions(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AppError("EMBEDDING_INVALID_CONFIG", "embedding 配置必须是对象", { status: 400 });
  }
  const modelId = input.modelId ?? DEFAULT_MODEL_ID;
  if (typeof modelId !== "string" || !modelId.trim() || modelId.length > 512) {
    throw new AppError("EMBEDDING_INVALID_CONFIG", "modelId 必须是非空字符串", { status: 400 });
  }
  const dimension = input.dimension ?? (modelId === DEFAULT_MODEL_ID ? DEFAULT_DIMENSION : null);
  if (dimension !== null && (!Number.isInteger(dimension) || dimension < 1 || dimension > 65_536)) {
    throw new AppError("EMBEDDING_INVALID_CONFIG", "dimension 必须是正整数或 null", { status: 400 });
  }
  const dtype = input.dtype ?? DEFAULT_DTYPE;
  if (typeof dtype !== "string" || !dtype.trim()) {
    throw new AppError("EMBEDDING_INVALID_CONFIG", "dtype 必须是非空字符串", { status: 400 });
  }
  const normalizePath = (value, label) => {
    if (value == null || value === "") return null;
    if (typeof value !== "string") {
      throw new AppError("EMBEDDING_INVALID_CONFIG", `${label} 必须是路径字符串`, { status: 400 });
    }
    return path.resolve(value);
  };
  const cacheDir = normalizePath(input.cacheDir, "cacheDir") ?? getDefaultModelRoot();
  const allowRemoteModels = input.allowRemoteModels === true;
  return {
    modelId: modelId.trim(),
    dimension,
    dtype: dtype.trim(),
    allowRemoteModels,
    cacheDir,
    localModelPath: normalizePath(input.localModelPath, "localModelPath") ?? (allowRemoteModels ? null : cacheDir),
  };
}

function vectorsFromTensor(output, count) {
  let values;
  if (output && typeof output.tolist === "function") {
    values = output.tolist();
  } else if (output?.data && Array.isArray(output.dims) && output.dims.length === 2) {
    const [rows, columns] = output.dims;
    values = Array.from({ length: rows }, (_, row) => (
      Array.from(output.data.slice(row * columns, (row + 1) * columns))
    ));
  }
  if (!Array.isArray(values) || values.length !== count || values.some((row) => !Array.isArray(row))) {
    throw new AppError("EMBEDDING_INVALID_OUTPUT", "embedding worker 返回了无效的张量形状", { status: 502 });
  }
  const dimension = values[0]?.length ?? 0;
  if (!dimension || values.some((row) => row.length !== dimension)) {
    throw new AppError("EMBEDDING_INVALID_OUTPUT", "embedding worker 返回了不一致的向量维度", { status: 502 });
  }
  const vectors = values.map((row) => {
    const vector = row.map(Number);
    if (vector.some((value) => !Number.isFinite(value))) {
      throw new AppError("EMBEDDING_INVALID_OUTPUT", "embedding worker 返回了非有限数值", { status: 502 });
    }
    return vector;
  });
  return { vectors, dimension };
}

class EmbeddingEngine {
  /** @param {{ loadTransformers?: () => any, logger?: any }} [options] */
  constructor({ loadTransformers, logger = silentLogger } = {}) {
    this.loadTransformers = loadTransformers ?? (() => require("@huggingface/transformers"));
    this.logger = logger;
    this.extractor = null;
    this.transformers = null;
    this.options = null;
    this.optionKey = null;
    this.state = "uninitialized";
    this.dimension = null;
    this.lastError = null;
    this.initPromise = null;
    /** @type {Promise<any>} */
    this.embedQueue = Promise.resolve();
    this.disposePromise = null;
  }

  status() {
    const ready = this.state === "ready";
    return {
      state: this.state,
      mode: ready ? "vector" : "lexical",
      ready,
      modelId: this.options?.modelId ?? DEFAULT_MODEL_ID,
      dimension: this.dimension ?? this.options?.dimension ?? null,
      expectedDimension: this.options?.dimension ?? null,
      modelSource: ready ? (this.options.allowRemoteModels ? "huggingface-or-cache" : "local") : "unavailable",
      allowRemoteModels: this.options?.allowRemoteModels ?? false,
      cacheDir: this.options?.cacheDir ?? null,
      localModelPath: this.options?.localModelPath ?? null,
      dtype: this.options?.dtype ?? DEFAULT_DTYPE,
      error: this.lastError,
    };
  }

  async initialize(input = {}) {
    if (this.disposePromise) await this.disposePromise;
    if (this.initPromise) return this.initPromise;
    const options = normalizeInitOptions(input);
    const optionKey = JSON.stringify(options);
    if (this.state === "ready" && this.optionKey === optionKey) return this.status();
    const promise = this.#initialize(options, optionKey);
    this.initPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.initPromise === promise) this.initPromise = null;
    }
  }

  async #initialize(options, optionKey) {
    this.state = "loading";
    this.lastError = null;
    this.dimension = null;
    try {
      await this.#disposeExtractor();
      this.transformers = await this.loadTransformers();
      const env = this.transformers?.env;
      if (!env || typeof this.transformers?.pipeline !== "function") {
        throw new Error("Transformers.js 未导出 env 或 pipeline");
      }
      env.allowLocalModels = true;
      env.allowRemoteModels = options.allowRemoteModels;
      env.useFS = true;
      env.useBrowserCache = false;
      env.useFSCache = true;
      env.cacheDir = options.cacheDir;
      if (!options.allowRemoteModels) env.localModelPath = options.localModelPath;
      this.options = options;
      this.optionKey = optionKey;
      this.logger.info("memory embedding model loading", {
        event: "memory.embedding.loading",
        modelId: options.modelId,
        dtype: options.dtype,
        allowRemoteModels: options.allowRemoteModels,
      });
      this.extractor = await this.transformers.pipeline("feature-extraction", options.modelId, {
        dtype: options.dtype,
      });
      this.state = "ready";
      this.logger.info("memory embedding model ready", {
        event: "memory.embedding.ready",
        modelId: options.modelId,
      });
      return this.status();
    } catch (err) {
      await this.#disposeExtractor();
      this.state = "lexical";
      this.lastError = errorRecord(err);
      this.logger.error("memory embedding initialization failed", {
        event: "memory.embedding.init_failed",
        modelId: options.modelId,
        error: this.lastError.message,
      });
      throw new AppError("EMBEDDING_INIT_FAILED", `本地 embedding 模型初始化失败：${err?.message ?? err}`, {
        status: 503,
        details: this.lastError,
      });
    }
  }

  async embed(texts, { inputType = null } = {}) {
    const normalized = normalizeTexts(texts);
    if (inputType !== null && inputType !== "query" && inputType !== "passage") {
      throw new AppError("EMBEDDING_INVALID_INPUT_TYPE", "inputType 必须是 query、passage 或 null", { status: 400 });
    }
    const operation = this.embedQueue.then(() => this.#embed(normalized, inputType));
    this.embedQueue = operation.catch(() => {});
    return operation;
  }

  async #embed(texts, inputType) {
    if (this.initPromise) await this.initPromise;
    if (this.state !== "ready" || !this.extractor) {
      throw new AppError("EMBEDDING_NOT_READY", "本地 embedding 模型尚未就绪", { status: 503 });
    }
    if (texts.length === 0) {
      return {
        vectors: [],
        dimension: this.dimension ?? this.options.dimension,
        modelId: this.options.modelId,
        inputType,
      };
    }
    const prepared = inputType ? texts.map((text) => `${inputType}: ${text}`) : texts;
    const output = await this.extractor(prepared, { pooling: "mean", normalize: true });
    const { vectors, dimension } = vectorsFromTensor(output, texts.length);
    if (this.options.dimension !== null && dimension !== this.options.dimension) {
      throw new AppError("EMBEDDING_DIMENSION_MISMATCH", `模型维度 ${dimension} 与配置维度 ${this.options.dimension} 不一致`, {
        status: 503,
        details: { expected: this.options.dimension, actual: dimension },
      });
    }
    this.dimension = dimension;
    return { vectors, dimension, modelId: this.options.modelId, inputType };
  }

  async dispose() {
    if (this.disposePromise) return this.disposePromise;
    const promise = (async () => {
      if (this.initPromise) await this.initPromise.catch(() => {});
      await this.embedQueue;
      await this.#disposeExtractor();
      this.state = "disposed";
      this.lastError = null;
      this.logger.info("memory embedding model disposed", { event: "memory.embedding.disposed" });
      return this.status();
    })();
    this.disposePromise = promise;
    try {
      return await promise;
    } finally {
      if (this.disposePromise === promise) this.disposePromise = null;
    }
  }

  async #disposeExtractor() {
    const extractor = this.extractor;
    this.extractor = null;
    if (typeof extractor?.dispose === "function") await extractor.dispose();
  }
}

module.exports = {
  PROTOCOL,
  DEFAULT_MODEL_ID,
  DEFAULT_DIMENSION,
  DEFAULT_DTYPE,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_INIT_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  EmbeddingEngine,
  errorRecord,
  getDefaultModelRoot,
  isProtocolMessage,
  normalizeInitOptions,
  normalizeTexts,
  silentLogger,
  vectorsFromTensor,
};
