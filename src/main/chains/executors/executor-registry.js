const { AppError } = require("../../lib/errors");
const { AgentExecutor } = require("./agent");
const { ScriptExecutor } = require("./script");
const { ProcessorExecutor } = require("./processor");
const { ToolExecutor } = require("./tool");
const { RetrievalExecutor } = require("./retrieval");
const { MapExecutor } = require("./map");
const { InputExecutor } = require("./form");
const { HumanExecutor } = require("./form");
const { SubchainExecutor } = require("./subchain");
const { ValidatorExecutor } = require("./validator");

const EXECUTOR_VERSIONS = Object.freeze({
  agent: "1.0.0",
  script: "1.0.0",
  processor: "1.0.0",
  tool: "1.0.0",
  retrieval: "1.0.0",
  map: "1.0.0",
  input: "1.0.0",
  human: "1.0.0",
  subchain: "1.0.0",
  validator: "1.0.0",
});

const EXECUTOR_CLASSES = Object.freeze({
  agent: AgentExecutor,
  script: ScriptExecutor,
  processor: ProcessorExecutor,
  tool: ToolExecutor,
  retrieval: RetrievalExecutor,
  map: MapExecutor,
  input: InputExecutor,
  human: HumanExecutor,
  subchain: SubchainExecutor,
  validator: ValidatorExecutor,
});

class ExecutorRegistry {
  constructor() {
    this.executors = new Map();
  }

  register(type, implementation, version = EXECUTOR_VERSIONS[type] ?? "1.0.0") {
    if (typeof type !== "string" || !type) throw new AppError("CHAIN_EXECUTOR_TYPE_INVALID", "执行器类型不能为空", { status: 400 });
    if (typeof implementation !== "function" && typeof implementation?.execute !== "function") {
      throw new AppError("CHAIN_EXECUTOR_INVALID", `执行器 ${type} 需要 execute 方法`, { status: 400 });
    }
    this.executors.set(type, { implementation, version });
    return this;
  }

  get(type) {
    const entry = this.executors.get(type);
    if (!entry) throw new AppError("CHAIN_EXECUTOR_NOT_FOUND", `未注册执行器: ${type}`, { status: 400 });
    return entry.implementation;
  }

  has(type) {
    return this.executors.has(type);
  }

  list() {
    return [...this.executors.entries()].map(([type, entry]) => ({ type, version: entry.version }));
  }

  async execute(node, input, context, signal) {
    const executor = this.get(node?.type);
    return executor.execute(node, input, context, signal);
  }
}

function createExecutorRegistry(overrides = {}) {
  const registry = new ExecutorRegistry();
  for (const [type, Executor] of Object.entries(EXECUTOR_CLASSES)) {
    registry.register(type, overrides[type] ? new overrides[type]() : new Executor(), EXECUTOR_VERSIONS[type]);
  }
  return registry;
}

module.exports = {
  AgentExecutor,
  EXECUTOR_CLASSES,
  EXECUTOR_VERSIONS,
  ExecutorRegistry,
  HumanExecutor,
  InputExecutor,
  MapExecutor,
  ProcessorExecutor,
  RetrievalExecutor,
  ScriptExecutor,
  SubchainExecutor,
  ToolExecutor,
  ValidatorExecutor,
  createExecutorRegistry,
};
