const vm = require("node:vm");
const { parentPort, workerData } = require("node:worker_threads");

function expressionLike(source) {
  return !/\b(?:return|throw|const|let|var|if|for|while|switch|try|break|continue|import|export)\b/.test(source)
    && !source.includes(";");
}

function execute({ source, input, args, timeoutMs, nodeId, expression }) {
  const sandbox = { input: null, args: null };
  const realm = vm.createContext(sandbox, {
    name: `chain-script:${nodeId}`,
    codeGeneration: { strings: false, wasm: false },
  });
  const logs = vm.runInContext(`(() => {
    const entries = [];
    const write = (...values) => {
      if (entries.length >= 100) return;
      entries.push(values.map((value) => {
        if (typeof value === "string") return value;
        try { return JSON.stringify(value); } catch { return String(value); }
      }).join(" ").slice(0, 4000));
    };
    globalThis.console = { log: write, info: write, warn: write, error: write, debug: write };
    return entries;
  })()`, realm, { timeout: 1000 });
  vm.runInContext([
    "delete globalThis.Promise",
    "delete globalThis.WeakRef",
    "delete globalThis.FinalizationRegistry",
    "delete globalThis.SharedArrayBuffer",
    "delete globalThis.Atomics",
    "delete globalThis.WebAssembly",
    "delete globalThis.queueMicrotask",
  ].join(";"), realm, { timeout: 1000 });
  const toRealmValue = (value) => vm.runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(value ?? null))})`, realm, { timeout: 1000 });
  realm.input = toRealmValue(input);
  realm.args = toRealmValue(args);
  const useExpression = expression === true || (expression !== false && expressionLike(source.trim()));
  const wrapped = useExpression
    ? `"use strict";(${source}\n)`
    : `"use strict";(function(input,args){\n${source}\n;return typeof result === "undefined" ? undefined : result;\n})(input,args)`;
  const script = new vm.Script(wrapped, { filename: `chain-script:${nodeId}.js` });
  const output = script.runInContext(realm, { timeout: timeoutMs });
  return { output: JSON.parse(JSON.stringify(output ?? null)), logs };
}

try {
  parentPort.postMessage({ ok: true, ...execute(workerData) });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: {
      name: error?.name,
      code: error?.code,
      message: String(error?.message ?? error),
      details: error?.details,
    },
  });
}
