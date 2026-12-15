import { hashToken, randomToken } from "./crypto";
import { getAccount } from "./db";
import { ApiError } from "./errors";
import { effectivePlan, validateAccountState } from "./plans";
import { decodeLowerHex, validateUuid } from "./protocol";
import { nowUnix } from "./time";
import type { AccountRow } from "./types";

export interface IssuedCredential {
  server_id: string;
  node: string;
  server_token: string;
  rotated: boolean;
}

export async function upsertAccount(
  db: D1Database,
  accountId: string,
  plan: string,
  status: string,
  validUntil: number | null,
): Promise<void> {
  validateUuid(accountId);
  try {
    validateAccountState(plan, status, validUntil);
  } catch (error) {
    throw ApiError.invalid(error instanceof Error ? error.message : String(error));
  }
  await db
    .prepare(
      `INSERT INTO accounts (id, plan, status, valid_until, suspended, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         plan = excluded.plan,
         status = excluded.status,
         valid_until = excluded.valid_until,
         suspended = excluded.suspended`,
    )
    .bind(accountId, plan, status, validUntil, status === "suspended" ? 1 : 0, nowUnix())
    .run();
}

export async function normalizeNode(node: string): Promise<string> {
  const value = node.trim();
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw ApiError.invalid("node must be 64 lowercase hex characters");
  }
  try {
    await crypto.subtle.importKey("raw", decodeLowerHex(value), { name: "Ed25519" }, false, ["verify"]);
  } catch {
    throw ApiError.invalid("node is not a valid Ed25519 public key");
  }
  return value;
}

export async function issueServerCredential(
  db: D1Database,
  accountId: string,
  nodeInput: string,
  requestedServerId: string | null,
  rotate: boolean,
): Promise<IssuedCredential> {
  validateUuid(accountId);
  const node = await normalizeNode(nodeInput);
  const account = await getAccount(db, accountId);
  if (!account) throw ApiError.notFound("account_not_found", "unknown account");
  const effective = effectivePlan(account, nowUnix());
  const existing = await db
    .prepare("SELECT server_id, account_id, revoked FROM servers WHERE node = ?")
    .bind(node)
    .first<{ server_id: string; account_id: string; revoked: number }>();

  const token = randomToken();
  const tokenHash = await hashToken(token);
  if (existing) {
    if (existing.account_id !== account.id) {
      throw ApiError.conflict("node_already_enrolled", "node is already enrolled under a different account");
    }
    if (requestedServerId && requestedServerId !== existing.server_id) {
      throw ApiError.conflict("server_id_mismatch", `node is already enrolled with server id ${existing.server_id}`);
    }
    if (!rotate) {
      throw ApiError.conflict("server_already_enrolled", "this server already has a credential; rotate it to replace the token");
    }
    await db.prepare("UPDATE servers SET token_hash = ?, revoked = 0 WHERE server_id = ?").bind(tokenHash, existing.server_id).run();
    return { server_id: existing.server_id, node, server_token: token, rotated: true };
  }

  const active = await db
    .prepare("SELECT COUNT(*) AS count FROM servers WHERE account_id = ? AND revoked = 0")
    .bind(account.id)
    .first<{ count: number }>();
  if (Math.max(0, active?.count ?? 0) >= effective.limits.servers) {
    throw ApiError.forbidden("server_limit", `the ${effective.plan} plan allows ${effective.limits.servers} registered server(s)`);
  }

  const serverId = requestedServerId ?? crypto.randomUUID();
  validateUuid(serverId);
  const taken = await db.prepare("SELECT 1 AS present FROM servers WHERE server_id = ?").bind(serverId).first();
  if (taken) throw ApiError.conflict("server_id_in_use", `server id ${serverId} is already in use`);
  await db
    .prepare(
      `INSERT INTO servers (server_id, account_id, node, token_hash, created_at, revoked)
       VALUES (?, ?, ?, ?, ?, 0)`,
    )
    .bind(serverId, account.id, node, tokenHash, nowUnix())
    .run();
  return { server_id: serverId, node, server_token: token, rotated: false };
}

export async function revokeServerCredential(db: D1Database, accountId: string, nodeInput: string): Promise<boolean> {
  validateUuid(accountId);
  const node = await normalizeNode(nodeInput);
  const result = await db
    .prepare("UPDATE servers SET revoked = 1 WHERE account_id = ? AND node = ? AND revoked = 0")
    .bind(accountId, node)
    .run();
  return (result.meta.changes ?? 0) !== 0;
}

export function requireAccount(account: AccountRow | null): AccountRow {
  if (!account) throw ApiError.notFound("account_not_found", "unknown account");
  return account;
}
