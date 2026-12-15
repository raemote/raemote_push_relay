import { ApiError } from "./errors";

export async function readBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > limit) {
    throw new ApiError(413, "payload_too_large", "request body is too large");
  }
  return bytes;
}

export function requireJson(request: Request): void {
  const value = request.headers.get("content-type");
  if (!value || value.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw ApiError.invalid("Content-Type must be application/json");
  }
}

export function parseJson<T>(body: Uint8Array): T {
  try {
    return JSON.parse(new TextDecoder().decode(body)) as T;
  } catch {
    throw ApiError.invalid("invalid JSON");
  }
}

export function bearer(request: Request): string {
  const value = request.headers.get("authorization");
  if (!value) throw ApiError.unauthenticated("missing Authorization header");
  const token = value.startsWith("Bearer ") ? value.slice(7) : value.startsWith("bearer ") ? value.slice(7) : null;
  if (!token || token.length === 0 || token.length > 512) {
    throw ApiError.unauthenticated("Authorization must be Bearer");
  }
  return token;
}

export function header(request: Request, name: string): string {
  const value = request.headers.get(name);
  if (!value) throw ApiError.unauthenticated(`missing ${name}`);
  return value;
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
