export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;

  constructor(status: number, code: string, message: string, retryAfter?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }

  static invalid(message: string): ApiError {
    return new ApiError(400, "invalid_request", message);
  }

  static unauthenticated(message: string): ApiError {
    return new ApiError(401, "unauthenticated", message);
  }

  static forbidden(code: string, message: string): ApiError {
    return new ApiError(403, code, message);
  }

  static notFound(code: string, message: string): ApiError {
    return new ApiError(404, code, message);
  }

  static conflict(code: string, message: string): ApiError {
    return new ApiError(409, code, message);
  }

  static quota(retryAfter: number): ApiError {
    return new ApiError(429, "quota_exceeded", "daily notification quota exhausted", retryAfter);
  }

  static unavailable(code: string, message: string, retryAfter?: number): ApiError {
    return new ApiError(503, code, message, retryAfter);
  }
}

export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function errorResponse(error: unknown): Response {
  const normalized =
    error instanceof ApiError ? error : (console.error("unhandled relay error", error), new ApiError(500, "internal", "internal server error"));
  const body: Record<string, unknown> = { error: normalized.code, message: normalized.message };
  if (normalized.retryAfter !== undefined) body.retry_after = normalized.retryAfter;
  const response = json(body, normalized.status);
  if (normalized.retryAfter !== undefined) {
    response.headers.set("retry-after", String(normalized.retryAfter));
  }
  return response;
}
