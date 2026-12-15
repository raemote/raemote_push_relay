import { nowUnix, nextMidnight, utcDay } from "./time";
import type { AccountRow, EffectivePlan } from "./types";

export async function getAccount(db: D1Database, accountId: string): Promise<AccountRow | null> {
  return db
    .prepare("SELECT id, plan, status, valid_until, suspended FROM accounts WHERE id = ?")
    .bind(accountId)
    .first<AccountRow>();
}

export async function usageToday(db: D1Database, accountId: string, now = nowUnix()): Promise<number> {
  const row = await db
    .prepare("SELECT count FROM usage WHERE account_id = ? AND day = ?")
    .bind(accountId, utcDay(now))
    .first<{ count: number }>();
  return Math.max(0, row?.count ?? 0);
}

export async function releaseQuota(db: D1Database, accountId: string, day: string): Promise<void> {
  await db
    .prepare("UPDATE usage SET count = count - 1 WHERE account_id = ? AND day = ? AND count > 0")
    .bind(accountId, day)
    .run();
}

export async function deleteIdempotency(db: D1Database, serverId: string, messageId: string): Promise<void> {
  await db.prepare("DELETE FROM idempotency WHERE server_id = ? AND id = ?").bind(serverId, messageId).run();
}

export async function deleteAccountRows(db: D1Database, accountId: string): Promise<boolean> {
  const exists = await db.prepare("SELECT 1 AS present FROM accounts WHERE id = ?").bind(accountId).first();
  if (!exists) return false;
  await db.batch([
    db.prepare("DELETE FROM bindings WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM devices WHERE account_id = ?").bind(accountId),
    db
      .prepare("DELETE FROM nonces WHERE server_id IN (SELECT server_id FROM servers WHERE account_id = ?)")
      .bind(accountId),
    db
      .prepare("DELETE FROM idempotency WHERE server_id IN (SELECT server_id FROM servers WHERE account_id = ?)")
      .bind(accountId),
    db.prepare("DELETE FROM servers WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM usage WHERE account_id = ?").bind(accountId),
    db.prepare("DELETE FROM accounts WHERE id = ?").bind(accountId),
  ]);
  return true;
}

export function usageJson(effective: EffectivePlan, used: number, now = nowUnix()) {
  const limit = effective.limits.push_per_day;
  return {
    day: utcDay(now),
    used,
    limit,
    remaining: Math.max(0, limit - used),
    reset_at: nextMidnight(now),
    plan: effective.plan,
    status: effective.status,
  };
}
