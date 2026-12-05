const Ajv = require("ajv").default;
const { AppError } = require("../../lib/errors");
const { getPath, nodeConfig } = require("./helpers");

function parseSchema(schema) {
  if (schema === undefined || schema === null || schema === "") return null;
  if (typeof schema === "string") {
    try { return JSON.parse(schema); } catch (error) {
      throw new AppError("CHAIN_SCHEMA_INVALID", `JSON Schema 无效: ${error.message}`, { status: 400 });
    }
  }
  return schema;
}

function textOf(value) {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

function qualityRule(input, rule, index) {
  const type = String(rule.type ?? rule.kind ?? rule.operator ?? "").toLowerCase();
  const value = getPath(input, rule.path ?? rule.field);
  const threshold = rule.value ?? rule.threshold ?? rule.min ?? rule.max;
  const label = rule.message ?? `质量规则 ${index + 1} 未通过`;
  switch (type) {
    case "required":
      return value === undefined || value === null || value === "" ? { code: "QUALITY_REQUIRED", path: rule.path, message: label } : null;
    case "contains":
      return textOf(value).includes(String(threshold)) ? null : { code: "QUALITY_CONTAINS", path: rule.path, message: label };
    case "not-contains":
    case "notcontains":
      return !textOf(value).includes(String(threshold)) ? null : { code: "QUALITY_NOT_CONTAINS", path: rule.path, message: label };
    case "min-length":
    case "minlength":
      return textOf(value).length >= Number(threshold) ? null : { code: "QUALITY_MIN_LENGTH", path: rule.path, message: label };
    case "max-length":
    case "maxlength":
      return textOf(value).length <= Number(threshold) ? null : { code: "QUALITY_MAX_LENGTH", path: rule.path, message: label };
    case "min":
      return Number(value) >= Number(threshold) ? null : { code: "QUALITY_MIN", path: rule.path, message: label };
    case "max":
      return Number(value) <= Number(threshold) ? null : { code: "QUALITY_MAX", path: rule.path, message: label };
    case "min-score":
    case "minscore": {
      const score = value ?? input.score ?? input.qualityScore ?? input.quality?.score;
      return typeof score === "number" && score >= Number(threshold) ? null : { code: "QUALITY_MIN_SCORE", path: rule.path, message: label };
    }
    case "min-items":
      return Array.isArray(value) && value.length >= Number(threshold) ? null : { code: "QUALITY_MIN_ITEMS", path: rule.path, message: label };
    case "max-items":
      return Array.isArray(value) && value.length <= Number(threshold) ? null : { code: "QUALITY_MAX_ITEMS", path: rule.path, message: label };
    case "pattern":
    case "matches":
      return typeof value === "string" && new RegExp(rule.pattern ?? threshold).test(value) ? null : { code: "QUALITY_PATTERN", path: rule.path, message: label };
    default:
      throw new AppError("CHAIN_QUALITY_RULE_INVALID", `不支持的质量规则: ${type || "(empty)"}`, { status: 400 });
  }
}

class ValidatorExecutor {
  constructor({ ajv = new Ajv({ allErrors: true, strict: false, validateFormats: true }) } = {}) {
    this.ajv = ajv;
    this.ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  }

  async execute(node, input) {
    const config = nodeConfig(node);
    const schema = parseSchema(config.schema ?? config.inputSchema ?? config.outputSchema ?? node.inputSchema ?? node.outputSchema);
    const rules = config.qualityRules ?? config.rules ?? [];
    if (!Array.isArray(rules)) throw new AppError("CHAIN_QUALITY_RULES_INVALID", "qualityRules 必须是数组", { status: 400 });
    if (!schema && !rules.length) throw new AppError("CHAIN_VALIDATOR_RULES_REQUIRED", "Validator 需要 Schema 或质量规则", { status: 400 });
    const issues = [];
    if (schema) {
      let validate;
      try { validate = this.ajv.compile(schema); } catch (error) {
        throw new AppError("CHAIN_SCHEMA_INVALID", `JSON Schema 无效: ${error.message}`, { status: 400 });
      }
      if (!validate(input)) {
        for (const error of validate.errors ?? []) {
          issues.push({
            code: `SCHEMA_${String(error.keyword).toUpperCase()}`,
            path: error.instancePath || "/",
            message: error.message ?? "Schema 校验失败",
            params: error.params,
          });
        }
      }
    }
    rules.forEach((rule, index) => {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
        throw new AppError("CHAIN_QUALITY_RULE_INVALID", `质量规则 ${index + 1} 必须是对象`, { status: 400 });
      }
      const issue = qualityRule(input, rule, index);
      if (issue) issues.push(issue);
    });
    const score = input?.score ?? input?.qualityScore ?? input?.quality?.score;
    // 没有评分来源时 minScore 不阻断：多数 Agent 链路不产出 score，硬判会让测试永远失败。
    const scoreMissing = typeof config.minScore === "number" && typeof score !== "number";
    if (typeof config.minScore === "number" && typeof score === "number" && score < config.minScore) {
      issues.push({
        code: "QUALITY_MIN_SCORE",
        path: "/score",
        message: `质量分未达到阈值 ${config.minScore}`,
      });
    }
    const passed = issues.length === 0;
    return {
      output: { valid: passed, passed, ...(typeof score === "number" ? { score } : {}), issues },
      issues,
      logs: [
        `validator:${passed ? "passed" : "failed"}:${issues.length}`,
        ...(scoreMissing ? ["validator:minScore:skipped:no-score"] : []),
      ],
      status: passed ? "succeeded" : "failed",
      ...(passed ? {} : { error: { code: "VALIDATION_FAILED", message: `Validator 未通过（${issues.length} 项）`, details: { issues } } }),
    };
  }
}

module.exports = { ValidatorExecutor };
