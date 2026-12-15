import { authenticateSigned } from "../auth";
import { deleteIdempotency, releaseQuota, usageToday } from "../db";
import { ApiError, json } from "../errors";
import { parseJson, readBody, requireJson } from "../http";
import { effectivePlan } from "../plans";
import {
  MAX_APNS_PAYLOAD_BYTES,
  MAX_BODY_BYTES,
  apnsPayload,
  namespacedCollapseAsync,
  sha256Hex,
  validatePushBody,
  type PushBody,
} from "../protocol";
import { nowUnix, nextMidnight, utcDay } from "../time";
import type { DeviceRow } from "../types";
import type { RouteHandler } from "../router";
import { createRuntime } from "../runtime";

const RATE_LIMIT_BURST = 5;

export const push: RouteHandler = async (request, env) => {
  requireJson(request);
  const raw = await readBody(request, MAX_BODY_BYTES);
  const runtime = createRuntime(env);
  const { server, account } = await authenticateSigned(runtime, request, raw);
  const body = parseJson<PushBody>(raw);
  const now = nowUnix();
  validatePushBody(body, now);
  const bodyHash = await sha256Hex(raw);

  const device = await runtime.db
    .prepare(
      `SELECT d.device_id, d.account_id, d.token_ciphertext, d.token_fingerprint,
              d.environment, d.topic, d.invalid
       FROM devices d
       JOIN bindings b ON b.device_id = d.device_id AND b.account_id = d.account_id
       WHERE b.server_id = ? AND b.account_id = ? AND d.device_id = ?`,
    )
    .bind(server.server_id, account.id, body.device_id)
    .first<DeviceRow>();
  if (!device) {
    throw ApiError.forbidden("forbidden_binding", "this server is not bound to the device");
  }
  if (device.invalid !== 0) {
    throw new ApiError(410, "device_gone", "the APNs token is no longer valid; register the device again");
  }

  const inserted = await runtime.db
    .prepare(
      `INSERT INTO idempotency (server_id, id, body_hash, response, created_at)
       VALUES (?, ?, ?, NULL, ?)
       ON CONFLICT(server_id, id) DO NOTHING`,
    )
    .bind(server.server_id, body.id, bodyHash, now)
    .run();
  if ((inserted.meta.changes ?? 0) === 0) {
    const existing = await runtime.db
      .prepare("SELECT body_hash, response FROM idempotency WHERE server_id = ? AND id = ?")
      .bind(server.server_id, body.id)
      .first<{ body_hash: string; response: string | null }>();
    if (!existing) {
      throw ApiError.conflict("id_conflict", "the idempotency record disappeared; retry with a fresh message id");
    }
    if (existing.body_hash !== bodyHash) {
      throw ApiError.conflict("id_conflict", "this message id was already used with different content");
    }
    if (existing.response !== null) {
      try {
        return json(JSON.parse(existing.response));
      } catch {
        return json({ ok: true, id: body.id, replayed: true });
      }
    }
    throw ApiError.conflict("id_in_progress", "this message id is already being sent");
  }

  const rateKey = `${account.id}:${body.device_id}`;
  const windowStart = now;
  const rate = await runtime.db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
         window_start = excluded.window_start
       WHERE window_start != excluded.window_start OR count < ?`,
    )
    .bind(rateKey, windowStart, RATE_LIMIT_BURST)
    .run();
  if ((rate.meta.changes ?? 0) === 0) {
    await deleteIdempotency(runtime.db, server.server_id, body.id);
    throw new ApiError(429, "rate_limited", "per-device notification rate limit reached", 1);
  }

  const effective = effectivePlan(account, now);
  const day = utcDay(now);
  const limit = effective.limits.push_per_day;
  const quota = await runtime.db
    .prepare(
      `INSERT INTO usage (account_id, day, count) VALUES (?, ?, 1)
       ON CONFLICT(account_id, day) DO UPDATE SET count = count + 1 WHERE count < ?`,
    )
    .bind(account.id, day, limit)
    .run();
  if ((quota.meta.changes ?? 0) === 0) {
    await deleteIdempotency(runtime.db, server.server_id, body.id);
    throw ApiError.quota(Math.max(0, nextMidnight(now) - now));
  }
  const used = await usageToday(runtime.db, account.id, now);
  const remaining = Math.max(0, limit - used);

  const rollback = () => rollbackPushAttempt(runtime.db, server.server_id, account.id, day, body.id);

  let token: string;
  try {
    token = await runtime.master.decryptToken(device.token_ciphertext);
  } catch (error) {
    console.error("stored APNs token is unreadable", error);
    await rollback();
    throw new ApiError(500, "internal", "stored device token is unreadable; the device must re-register");
  }

  const payload = apnsPayload(server.node, body);
  if (payload.length > MAX_APNS_PAYLOAD_BYTES) {
    await rollback();
    throw new ApiError(413, "payload_too_large", "final APNs payload exceeds 4096 bytes");
  }
  const collapse = body.collapse === null ? null : await namespacedCollapseAsync(server.node, body.collapse);
  const apnsId = crypto.randomUUID();
  const result = await runtime.apns.send(
    { token, topic: device.topic, environment: device.environment as "development" | "production" },
    payload,
    body.exp,
    collapse,
    apnsId,
  );

  if (!result.ok) {
    await rollback();
    throw await apnsFailure(runtime.db, device, account.id, result.failure);
  }

  const response = { ok: true, id: body.id, apns_id: result.receipt.apns_id, remaining };
  try {
    await runtime.db
      .prepare("UPDATE idempotency SET response = ? WHERE server_id = ? AND id = ?")
      .bind(JSON.stringify(response), server.server_id, body.id)
      .run();
  } catch (error) {
    console.error("APNs accepted the push but the idempotency response was not stored", error);
  }
  return json(response);
};

/// Undo the quota and idempotency reservation for a push that never reached
/// APNs, so the caller may safely retry the same message id.
async function rollbackPushAttempt(
  db: D1Database,
  serverId: string,
  accountId: string,
  day: string,
  messageId: string,
): Promise<void> {
  await releaseQuota(db, accountId, day);
  await deleteIdempotency(db, serverId, messageId);
}

async function apnsFailure(
  db: D1Database,
  device: DeviceRow,
  accountId: string,
  failure: import("../apns").ApnsFailure,
): Promise<ApiError> {
  switch (failure.kind) {
    case "invalid_token":
      console.warn("APNs token is invalid; deleting bindings", { device_id: device.device_id, reason: failure.reason });
      await db.batch([
        db.prepare("DELETE FROM bindings WHERE device_id = ? AND account_id = ?").bind(device.device_id, accountId),
        db.prepare("DELETE FROM devices WHERE device_id = ? AND account_id = ?").bind(device.device_id, accountId),
      ]);
      return new ApiError(410, "device_gone", "the APNs token is no longer valid; register the device again");
    case "payload_too_large":
      return new ApiError(413, "payload_too_large", "APNs rejected the payload as too large");
    case "rejected":
      console.warn("APNs rejected push", { status: failure.status, reason: failure.reason });
      return new ApiError(502, "apns_rejected", "APNs rejected the notification");
    case "unavailable":
      console.warn("APNs temporarily unavailable", { status: failure.status, reason: failure.reason });
      return new ApiError(503, "apns_unavailable", "APNs is temporarily unavailable", failure.retry_after);
  }
}
