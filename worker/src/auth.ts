import { constantTimeEqual, header, bearer } from "./http";
import { ApiError } from "./errors";
import { hashToken } from "./crypto";
import { nowUnix } from "./time";
import { b64urlDecode, decodeLowerHex, requestCanonical } from "./protocol";
import type { AccountRow, Runtime, ServerRow } from "./types";

const TIMESTAMP_SKEW_SECS = 60;
const NONCE_WINDOW_SECS = 300;

interface ServerAccountRow {
  server_id: string;
  server_account_id: string;
  node: string;
  token_hash: string;
  revoked: number;
  account_id: string;
  plan: string;
  status: string;
  valid_until: number | null;
  suspended: number;
}

export async function authenticateSigned(
  runtime: Runtime,
  request: Request,
  body: Uint8Array<ArrayBuffer>,
): Promise<{ server: ServerRow; account: AccountRow }> {
  // Derive the signed method and path from the request itself, so callers
  // cannot verify a signature against one route while handling another.
  const method = request.method;
  const path = new URL(request.url).pathname;
  const token = bearer(request);
  const node = header(request, "x-raemote-node");
  const timestampText = header(request, "x-raemote-timestamp");
  const nonce = header(request, "x-raemote-nonce");
  const signatureText = header(request, "x-raemote-signature");

  if (!/^\d+$/.test(timestampText)) throw ApiError.unauthenticated("invalid timestamp");
  const timestamp = Number(timestampText);
  if (!Number.isSafeInteger(timestamp)) throw ApiError.unauthenticated("invalid timestamp");
  if (b64urlDecode(nonce).length !== 16) throw ApiError.unauthenticated("invalid nonce");
  const signature = b64urlDecode(signatureText);
  if (signature.length !== 64) throw ApiError.unauthenticated("invalid signature encoding");

  const now = nowUnix();
  if (Math.abs(timestamp - now) > TIMESTAMP_SKEW_SECS) {
    throw ApiError.unauthenticated("timestamp outside the allowed window");
  }

  const tokenHash = await hashToken(token);
  const row = await runtime.db
    .prepare(
      `SELECT s.server_id, s.account_id AS server_account_id, s.node, s.token_hash, s.revoked,
              a.id AS account_id, a.plan, a.status, a.valid_until, a.suspended
       FROM servers s JOIN accounts a ON a.id = s.account_id
       WHERE s.token_hash = ?`,
    )
    .bind(tokenHash)
    .first<ServerAccountRow>();
  if (!row) throw ApiError.unauthenticated("unknown server token");
  if (!constantTimeEqual(row.token_hash, tokenHash)) {
    throw ApiError.unauthenticated("unknown server token");
  }
  if (row.revoked !== 0) {
    throw ApiError.forbidden("server_revoked", "this server credential has been revoked");
  }
  if (row.node !== node) {
    throw ApiError.forbidden("server_not_enrolled", "this node is not enrolled under the server token");
  }

  let publicKey: CryptoKey;
  try {
    publicKey = await crypto.subtle.importKey("raw", decodeLowerHex(node), { name: "Ed25519" }, false, ["verify"]);
  } catch {
    throw ApiError.unauthenticated("invalid node public key");
  }
  const canonical = await requestCanonical(node, method, path, timestamp, nonce, body);
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      signature,
      new TextEncoder().encode(canonical),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new ApiError(401, "bad_signature", "request signature verification failed");

  const [, inserted] = await runtime.db.batch([
    runtime.db.prepare("DELETE FROM nonces WHERE expires_at < ?").bind(now),
    runtime.db
      .prepare(
        `INSERT INTO nonces (server_id, nonce, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(server_id, nonce) DO NOTHING`,
      )
      .bind(row.server_id, nonce, now + NONCE_WINDOW_SECS),
  ]);
  if ((inserted.meta.changes ?? 0) === 0) {
    throw ApiError.conflict("replayed_nonce", "this nonce has already been used");
  }

  if (row.suspended !== 0 || row.status === "suspended") {
    throw ApiError.forbidden("account_suspended", "this account is suspended");
  }

  return {
    server: {
      server_id: row.server_id,
      account_id: row.server_account_id,
      node: row.node,
      token_hash: row.token_hash,
      revoked: row.revoked,
    },
    account: {
      id: row.account_id,
      plan: row.plan,
      status: row.status,
      valid_until: row.valid_until,
      suspended: row.suspended,
    },
  };
}

export function authenticateAdmin(runtime: Runtime, request: Request): void {
  if (!runtime.adminToken) {
    throw ApiError.notFound("admin_not_configured", "admin routes are disabled");
  }
  const token = bearer(request);
  if (!constantTimeEqual(token, runtime.adminToken)) {
    throw ApiError.unauthenticated("invalid admin credential");
  }
}
