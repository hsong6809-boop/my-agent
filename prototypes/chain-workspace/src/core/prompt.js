import Ajv from "ajv";

const VARIABLE_PATTERN = /{{\s*([^{}]+?)\s*}}/g;
const ALLOWED_PATTERN = /^(?:input\.goal|upstream\.([A-Za-z0-9_-]+)\.output)$/;
const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
const schemaValidators = new Map();

function stringifyOutput(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function compilePrompt(prompt, { goal = "", upstream = {} } = {}) {
  const unknown = [];
  const compiled = String(prompt ?? "").replace(VARIABLE_PATTERN, (match, rawName) => {
    const name = rawName.trim();
    const allowed = ALLOWED_PATTERN.exec(name);
    if (!allowed) {
      unknown.push(name);
      return match;
    }
    if (name === "input.goal") return String(goal ?? "");
    const nodeId = allowed[1];
    return stringifyOutput(upstream[nodeId]);
  });
  if (unknown.length) {
    const error = new Error(`提示词包含未知变量: ${[...new Set(unknown)].join(", ")}`);
    error.code = "UNKNOWN_PROMPT_VARIABLE";
    throw error;
  }
  return compiled;
}

export function parseNodeOutput(output) {
  if (output && typeof output === "object" && !Array.isArray(output)) return output;
  if (typeof output !== "string") {
    const error = new Error("节点输出必须是 JSON 对象");
    error.code = "INVALID_NODE_OUTPUT";
    throw error;
  }
  try {
    const parsed = JSON.parse(output);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("节点输出必须是 JSON 对象");
    return parsed;
  } catch {
    const error = new Error("节点输出不是合法 JSON 对象");
    error.code = "INVALID_NODE_OUTPUT";
    throw error;
  }
}

export function isValidOutputSchema(schema) {
  if (typeof schema !== "string" || !schema.trim()) return false;
  try {
    const schemaObject = JSON.parse(schema);
    if (schemaObject?.$async === true) return false;
    ajv.compile(schemaObject);
    return true;
  } catch {
    return false;
  }
}

export function validateNodeOutput(output, schema) {
  const parsed = parseNodeOutput(output);
  if (!isValidOutputSchema(schema)) {
    const error = new Error("节点必须配置合法 JSON Schema 输出契约");
    error.code = "INVALID_OUTPUT_SCHEMA";
    throw error;
  }
  let validate = schemaValidators.get(schema);
  if (!validate) {
    validate = ajv.compile(typeof schema === "string" ? JSON.parse(schema) : schema);
    if (validate.$async) {
      const error = new Error("不支持异步 JSON Schema");
      error.code = "INVALID_OUTPUT_SCHEMA";
      throw error;
    }
    schemaValidators.set(schema, validate);
  }
  if (!validate(parsed)) {
    const error = new Error(`输出不符合契约: ${ajv.errorsText(validate.errors)}`);
    error.code = "OUTPUT_SCHEMA_FAILED";
    error.details = validate.errors;
    throw error;
  }
  return parsed;
}
