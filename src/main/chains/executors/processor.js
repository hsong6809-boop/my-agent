const { AppError } = require("../../lib/errors");
const { clone, deepMerge, getPath, nodeConfig, resolvePath, resolveTemplate } = require("./helpers");

function scopeFor(input, config, item, index) {
  const scope = Object.assign(Object.create(null), input && typeof input === "object" && !Array.isArray(input) ? input : {});
  scope.input = input;
  scope.args = config.args ?? {};
  scope.item = item;
  scope.index = index;
  return scope;
}

function itemsFrom(input, config) {
  if (Array.isArray(input)) return input;
  const value = getPath(input, config.itemsFrom ?? config.source ?? "items");
  if (!Array.isArray(value)) {
    throw new AppError("CHAIN_PROCESSOR_ITEMS_INVALID", "Processor 需要数组输入", { status: 400 });
  }
  return value;
}

function mapValue(item, config, index, input) {
  const scope = scopeFor(input, config, item, index);
  if (config.mapping && typeof config.mapping === "object") return resolveTemplate(config.mapping, scope);
  if (Array.isArray(config.fields)) {
    const result = {};
    for (const field of config.fields) {
      const from = field.from ?? field.path;
      const to = field.to ?? from;
      result[to] = clone(getPath(scope, from));
    }
    return result;
  }
  if (config.template !== undefined) return resolveTemplate(config.template, scope);
  return clone(item);
}

function compare(actual, operator, expected) {
  switch (operator) {
    case "eq": return actual === expected;
    case "neq": return actual !== expected;
    case "gt": return actual > expected;
    case "gte": return actual >= expected;
    case "lt": return actual < expected;
    case "lte": return actual <= expected;
    case "in": return Array.isArray(expected) && expected.includes(actual);
    case "not-in": return Array.isArray(expected) && !expected.includes(actual);
    case "contains": return typeof actual === "string" ? actual.includes(String(expected)) : Array.isArray(actual) && actual.includes(expected);
    case "not-contains": return typeof actual === "string" ? !actual.includes(String(expected)) : Array.isArray(actual) && !actual.includes(expected);
    case "exists": return actual !== undefined && actual !== null;
    case "truthy": return Boolean(actual);
    case "falsy": return !actual;
    case "matches": return typeof actual === "string" && new RegExp(expected).test(actual);
    default: throw new AppError("CHAIN_PROCESSOR_OPERATOR_INVALID", `不支持的过滤操作: ${operator}`, { status: 400 });
  }
}

function matches(item, condition, scope) {
  if (typeof condition === "string") return Boolean(getPath(scope, condition));
  if (!condition || typeof condition !== "object") {
    throw new AppError("CHAIN_PROCESSOR_CONDITION_INVALID", "过滤条件必须是对象或字段路径", { status: 400 });
  }
  const path = condition.path ?? condition.field ?? condition.from;
  return compare(getPath(scope, path), condition.operator ?? condition.op ?? "eq", condition.value ?? condition.expected);
}

function mergeValues(input, config) {
  const scope = scopeFor(input, config);
  let values;
  if (Array.isArray(config.sources)) values = config.sources.map((source) => resolvePath(scope, source));
  else if (typeof config.sources === "string") values = [resolvePath(scope, config.sources)];
  else if (Array.isArray(input)) values = input;
  else if (Array.isArray(config.inputs)) values = config.inputs.map((source) => resolvePath(scope, source));
  else values = [input];
  if (config.mergeRule === "concat" || config.rule === "concat") return values.flat();
  if (config.mergeRule === "deep" || config.rule === "deep") return deepMerge(...values);
  return values.reduce((result, value) => Object.assign(result, value && typeof value === "object" ? clone(value) : { value: clone(value) }), {});
}

class ProcessorExecutor {
  async execute(node, input) {
    const config = nodeConfig(node);
    const operation = String(config.operation ?? config.action ?? config.op ?? "").toLowerCase();
    let output;
    let count = 0;
    switch (operation) {
      case "map": {
        const items = itemsFrom(input, config);
        output = items.map((item, index) => mapValue(item, config, index, input));
        count = output.length;
        break;
      }
      case "filter": {
        const items = itemsFrom(input, config);
        const conditions = config.conditions ?? config.rules ?? config.condition ?? [];
        const list = Array.isArray(conditions) ? conditions : [conditions];
        output = items.filter((item, index) => {
          const scope = scopeFor(input, config, item, index);
          return list.every((condition) => matches(item, condition, scope));
        });
        count = items.length - output.length;
        break;
      }
      case "merge":
        output = mergeValues(input, config);
        count = Array.isArray(output) ? output.length : Object.keys(output).length;
        break;
      case "template":
        output = resolveTemplate(config.template ?? config.mapping ?? "{{input}}", scopeFor(input, config));
        count = 1;
        break;
      case "format": {
        if (config.template !== undefined || config.mapping !== undefined || config.fields !== undefined) {
          output = mapValue(input, config, 0, input);
        } else {
          const format = config.format ?? "json";
          const value = getPath(input, config.source ?? config.path);
          if (format === "json") output = JSON.stringify(value, null, Number(config.indent ?? 2));
          else if (format === "text" || format === "string") output = String(value);
          else if (format === "upper") output = String(value).toUpperCase();
          else if (format === "lower") output = String(value).toLowerCase();
          else throw new AppError("CHAIN_PROCESSOR_FORMAT_INVALID", `不支持的格式化方式: ${format}`, { status: 400 });
        }
        count = 1;
        break;
      }
      default:
        throw new AppError("CHAIN_PROCESSOR_OPERATION_INVALID", "Processor 需要 map/filter/merge/template/format 操作", { status: 400 });
    }
    return { output, logs: [`processor:${operation}:${count}`], status: "succeeded" };
  }
}

module.exports = { ProcessorExecutor };
