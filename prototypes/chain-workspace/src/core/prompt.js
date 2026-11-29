const VARIABLE_PATTERN = /{{\s*([^{}]+?)\s*}}/g;
const ALLOWED_PATTERN = /^(?:input\.goal|upstream\.([A-Za-z0-9_-]+)\.output)$/;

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
  if (output && typeof output === "object") return output;
  if (typeof output !== "string") throw new Error("节点输出必须是对象或 JSON 字符串");
  try {
    const parsed = JSON.parse(output);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("节点输出必须是JSON对象");
    return parsed;
  } catch {
    const error = new Error("节点输出不是合法 JSON");
    error.code = "INVALID_NODE_OUTPUT";
    throw error;
  }
}
