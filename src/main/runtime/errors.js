const { AppError } = require("../lib/errors");

class RuntimeError extends AppError {
  /**
   * @param {string} code
   * @param {string} message
   * @param {import("../lib/errors").AppErrorOptions & { code?: string }} [options]
   */
  constructor(code, message, options = {}) {
    super(code, message, { status: 409, ...options });
    this.name = "RuntimeError";
  }
}

class EngineError extends RuntimeError {
  /**
   * @param {string} message
   * @param {import("../lib/errors").AppErrorOptions & { code?: string }} [options]
   */
  constructor(message, options = {}) {
    super(options.code ?? "ENGINE_ERROR", message, { status: 502, ...options });
    this.name = "EngineError";
  }
}

class BudgetExceededError extends RuntimeError {
  constructor(reasons, usage) {
    super("BUDGET_EXCEEDED", "任务预算已耗尽", {
      status: 409,
      details: { reasons, usage },
    });
    this.name = "BudgetExceededError";
  }
}

class RecoveryConfirmationError extends RuntimeError {
  constructor(stepId) {
    super("RECOVERY_CONFIRMATION_REQUIRED", "恢复不可幂等步骤前需要用户确认", {
      status: 409,
      details: { stepId },
    });
    this.name = "RecoveryConfirmationError";
  }
}

/**
 * @param {*} error
 * @returns {{ name: string, code: string, message: string, details?: * } | null}
 */
function errorRecord(error) {
  if (!error) return null;
  return {
    name: error.name || "Error",
    code: error.code || "INTERNAL_ERROR",
    message: String(error.message || error),
    ...(error.details === undefined ? {} : { details: structuredClone(error.details) }),
  };
}

module.exports = {
  RuntimeError,
  EngineError,
  BudgetExceededError,
  RecoveryConfirmationError,
  errorRecord,
};
