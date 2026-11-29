const { isDeepStrictEqual } = require("util");

const CONDITION_OPERATORS = Object.freeze([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "exists",
  "truthy",
]);

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSafePath(path) {
  if (typeof path !== "string" || !path || path.length > 1024) return false;
  const segments = path.split(".");
  return segments.length <= 64 && segments.every((segment) =>
    Boolean(segment)
    && !FORBIDDEN_SEGMENTS.has(segment)
    && Array.from(segment).every((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f && !"[]()".includes(character);
    }));
}

function readPath(source, path) {
  if (!isSafePath(path)) return { exists: false, value: undefined };
  let current = source;
  for (const segment of path.split(".")) {
    if (current === null || (typeof current !== "object" && typeof current !== "function")) {
      return { exists: false, value: undefined };
    }
    const descriptor = Object.getOwnPropertyDescriptor(current, segment);
    if (!descriptor || !("value" in descriptor)) return { exists: false, value: undefined };
    current = descriptor.value;
  }
  return { exists: true, value: current };
}

function getPath(source, path) {
  return readPath(source, path).value;
}

function evaluateCondition(condition, source) {
  if (!isRecord(condition) || !isSafePath(condition.field) || !CONDITION_OPERATORS.includes(condition.op)) {
    return false;
  }
  const actual = readPath(source, condition.field);
  const expected = condition.value;
  switch (condition.op) {
    case "eq":
      return isDeepStrictEqual(actual.value, expected);
    case "neq":
      return !isDeepStrictEqual(actual.value, expected);
    case "gt":
      return typeof actual.value === "number" && typeof expected === "number" && actual.value > expected;
    case "gte":
      return typeof actual.value === "number" && typeof expected === "number" && actual.value >= expected;
    case "lt":
      return typeof actual.value === "number" && typeof expected === "number" && actual.value < expected;
    case "lte":
      return typeof actual.value === "number" && typeof expected === "number" && actual.value <= expected;
    case "in":
      return Array.isArray(actual.value) && actual.value.some((item) => isDeepStrictEqual(item, expected));
    case "not_in":
      return Array.isArray(actual.value) && !actual.value.some((item) => isDeepStrictEqual(item, expected));
    case "exists":
      return actual.exists;
    case "truthy":
      return actual.exists && Boolean(actual.value);
    default:
      return false;
  }
}

module.exports = { CONDITION_OPERATORS, evaluateCondition, getPath, isSafePath };
