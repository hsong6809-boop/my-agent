import type { ApiResult } from "./agent";

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  requestId?: string;

  constructor(message: string, options: { status?: number; code?: string; details?: unknown; requestId?: string } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = options.status ?? 500;
    this.code = options.code ?? "INTERNAL_ERROR";
    this.details = options.details;
    this.requestId = options.requestId;
  }
}

export async function call<T>(pending: Promise<ApiResult<T> | { ok: true; data: T } | { ok: false; error: unknown }>): Promise<T> {
  const result = await pending;
  if (result.ok) return (result as { data: T }).data;
  const error = (result as { error?: { message?: string; code?: string; status?: number; details?: unknown; requestId?: string }; data?: unknown; status?: number }).error;
  if (error && typeof error === "object") {
    throw new ApiError(error.message ?? "请求失败", {
      status: error.status,
      code: error.code,
      details: error.details,
      requestId: error.requestId,
    });
  }
  const fallback = result as { status?: number; data?: unknown };
  throw new ApiError(typeof fallback.data === "string" ? fallback.data : "请求失败", {
    status: fallback.status,
  });
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
