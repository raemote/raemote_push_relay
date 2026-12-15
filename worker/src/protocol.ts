import { ApiError } from "./errors";

export const SIGNATURE_PREFIX = "raemote-push-v1";
export const MAX_APNS_PAYLOAD_BYTES = 4096;
export const MAX_EXPIRY_SECS = 7 * 24 * 60 * 60;
export const MAX_BODY_BYTES = 8 * 1024;

export interface PushBody {
  v: number;
  id: string;
  device_id: string;
  key_id: string;
  nonce: string;
  ct: string;
  exp: number;
  collapse: string | null;
  priority: string;
}

const encoder = new TextEncoder();

export function b64urlDecode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
    throw ApiError.invalid("invalid base64url");
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw ApiError.invalid("invalid base64url");
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function isLowerHex(value: string): boolean {
  return value.length > 0 && /^[0-9a-f]+$/.test(value);
}

export function decodeLowerHex(value: string): Uint8Array<ArrayBuffer> {
  if (!isLowerHex(value) || value.length % 2 !== 0) throw new Error("invalid lowercase hex");
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function hexEncode(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(input: Uint8Array<ArrayBuffer> | string): Promise<string> {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  return hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export async function requestCanonical(
  node: string,
  method: string,
  path: string,
  timestamp: number,
  nonce: string,
  body: Uint8Array<ArrayBuffer>,
): Promise<string> {
  return `${SIGNATURE_PREFIX}\n${node}\n${method}\n${path}\n${timestamp}\n${nonce}\n${await sha256Hex(body)}`;
}

export function normalizeApnsToken(value: string): string {
  const token = value.trim();
  if (token.length < 2 || token.length > 400 || token.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(token)) {
    throw ApiError.invalid("APNs token must be hex and at most 200 bytes");
  }
  return token.toLowerCase();
}

export function validateTopic(topic: string): void {
  if (!topic || topic.length > 255 || !/^[A-Za-z0-9._-]+$/.test(topic)) {
    throw ApiError.invalid("invalid APNs topic");
  }
}

export function validateUuid(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) {
    throw ApiError.invalid("invalid UUID");
  }
}

export function validatePushBody(body: PushBody, now: number): void {
  if (body.v !== 1) throw ApiError.invalid("unsupported envelope version");
  validateUuid(body.id);
  validateUuid(body.device_id);
  if (body.key_id.length !== 16 || !isLowerHex(body.key_id)) {
    throw ApiError.invalid("key_id must be 16 lowercase hex characters");
  }
  if (b64urlDecode(body.nonce).length !== 12) throw ApiError.invalid("nonce must be 12 bytes");
  const ciphertext = b64urlDecode(body.ct);
  if (ciphertext.length < 17) throw ApiError.invalid("ciphertext is too short");
  if (ciphertext.length > 3000) throw ApiError.invalid("ciphertext is too large");
  if (body.exp <= now) throw ApiError.invalid("envelope has already expired");
  if (body.exp > now + MAX_EXPIRY_SECS) throw ApiError.invalid("envelope expiry is too far in the future");
  if (body.priority !== "normal") throw ApiError.invalid("unsupported priority");
  if (body.collapse !== null) {
    if (body.collapse.length === 0 || body.collapse.length > 128 || /[\u0000-\u001f\u007f]/.test(body.collapse)) {
      throw ApiError.invalid("invalid collapse id");
    }
  }
}

export function namespacedCollapse(node: string, value: string): string {
  const prefix = `${node.slice(0, 8)}-`;
  const remaining = 64 - prefix.length;
  if (value.length <= remaining) return `${prefix}${value}`;
  // The hash is filled asynchronously by the caller for long inputs; this
  // synchronous fallback is replaced in pushPayloadNamespace below.
  return `${prefix}${value.slice(0, remaining)}`;
}

export async function namespacedCollapseAsync(node: string, value: string): Promise<string> {
  const prefix = `${node.slice(0, 8)}-`;
  const remaining = 64 - prefix.length;
  if (value.length <= remaining) return `${prefix}${value}`;
  return `${prefix}${(await sha256Hex(value)).slice(0, 32)}`;
}

export function apnsPayload(node: string, body: PushBody): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    JSON.stringify({
      aps: {
        alert: { title: "Raemote", body: "New notification" },
        "mutable-content": 1,
        sound: "default",
        "thread-id": `raemote.${node.slice(0, 8)}`,
      },
      raemote: {
        v: body.v,
        id: body.id,
        node,
        device_id: body.device_id,
        key_id: body.key_id,
        nonce: body.nonce,
        ct: body.ct,
        exp: body.exp,
      },
    }),
  );
}
