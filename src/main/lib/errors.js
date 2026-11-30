/**
 * @typedef {object} AppErrorOptions
 * @property {number} [status]
 * @property {*} [details]
 * @property {string} [requestId]
 * @property {boolean} [retryable]
 */

class AppError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {AppErrorOptions} [options]
   */
  constructor(code, message, { status = 400, details, requestId, retryable } = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
    this.details = details;
    this.requestId = requestId;
    this.retryable = retryable;
  }
}

function errorEnvelope(err, requestId) {
  if (err instanceof AppError) {
    return {
      ok: false,
      error: {
        code: err.code,
        message: err.message,
        status: err.status,
        details: err.details,
        requestId: err.requestId ?? requestId,
      },
    };
  }
  return {
    ok: false,
    error: {
      code: "INTERNAL_ERROR",
      message: String(err?.message ?? err),
      status: 500,
      requestId,
    },
  };
}

function normalizeError(err, fallback = "请求失败") {
  if (err instanceof AppError) return err;
  return new AppError("INTERNAL_ERROR", err?.message ? String(err.message) : fallback, {
    status: 500,
    details: err,
  });
}

module.exports = { AppError, errorEnvelope, normalizeError };
