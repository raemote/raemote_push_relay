import { authenticateSigned } from "../auth";
import { effectivePlan } from "../plans";
import { ApiError, json } from "../errors";
import { parseJson, readBody, requireJson } from "../http";
import {
  MAX_BODY_BYTES,
  normalizeApnsToken,
  validateTopic,
  validateUuid,
} from "../protocol";
import { nowUnix } from "../time";
import type { RouteHandler } from "../router";
import { createRuntime } from "../runtime";
import { usageToday } from "../db";

interface RegisterBody {
  apns_token: string;
  environment: string;
  topic: string;
  previous_device_id?: string | null;
}

function environment(value: string): "development" | "production" {
  if (value === "development" || value === "production") return value;
  throw ApiError.invalid("environment must be development or production");
}

export const registerDevice: RouteHandler = async (request, env) => {
  requireJson(request);
  const body = await readBody(request, MAX_BODY_BYTES);
  const runtime = createRuntime(env);
  const url = new URL(request.url);
  const { server, account } = await authenticateSigned(runtime, request, "POST", url.pathname, body);
  const parsed = parseJson<RegisterBody>(body);
  const apnsToken = normalizeApnsToken(parsed.apns_token);
  const targetEnvironment = environment(parsed.environment);
  if (targetEnvironment !== runtime.apnsEnvironment) {
    throw ApiError.invalid(`this relay accepts ${runtime.apnsEnvironment} APNs tokens only`);
  }
  validateTopic(parsed.topic);
  if (!runtime.topics.includes(parsed.topic)) {
    throw ApiError.invalid("APNs topic is not allowed by this relay");
  }
  if (parsed.previous_device_id) validateUuid(parsed.previous_device_id);

  const now = nowUnix();
  const effective = effectivePlan(account, now);
  const fingerprint = await runtime.master.fingerprint(apnsToken);
  const ciphertext = await runtime.master.encryptToken(apnsToken);
  const existing = await runtime.db
    .prepare(
      `SELECT device_id FROM devices
       WHERE account_id = ? AND token_fingerprint = ?`,
    )
    .bind(account.id, fingerprint)
    .first<{ device_id: string }>();

  let deviceId: string;
  if (existing) {
    deviceId = existing.device_id;
    await runtime.db
      .prepare(
        `UPDATE devices
         SET token_ciphertext = ?, environment = ?, topic = ?, invalid = 0
         WHERE device_id = ?`,
      )
      .bind(ciphertext, targetEnvironment, parsed.topic, deviceId)
      .run();
  } else {
    deviceId = crypto.randomUUID();
    const inserted = await runtime.db
      .prepare(
        `INSERT INTO devices
           (device_id, account_id, token_ciphertext, token_fingerprint, environment, topic, created_at, invalid)
         SELECT ?, ?, ?, ?, ?, ?, ?, 0
         WHERE (SELECT COUNT(*) FROM devices WHERE account_id = ? AND invalid = 0) < ?`,
      )
      .bind(deviceId, account.id, ciphertext, fingerprint, targetEnvironment, parsed.topic, now, account.id, effective.limits.devices)
      .run();
    if ((inserted.meta.changes ?? 0) === 0) {
      throw ApiError.forbidden(
        "device_limit",
        `the ${effective.plan} plan allows ${effective.limits.devices} registered device(s)`,
      );
    }
  }

  const previous = parsed.previous_device_id;
  const statements = [];
  if (previous && previous !== deviceId) {
    statements.push(
      runtime.db
        .prepare("DELETE FROM bindings WHERE server_id = ? AND device_id = ? AND account_id = ?")
        .bind(server.server_id, previous, account.id),
      runtime.db
        .prepare(
          `DELETE FROM devices
           WHERE device_id = ? AND account_id = ?
             AND NOT EXISTS (SELECT 1 FROM bindings WHERE device_id = ?)`,
        )
        .bind(previous, account.id, previous),
    );
  }
  statements.push(
    runtime.db
      .prepare(
        `INSERT INTO bindings (server_id, device_id, account_id, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(server_id, device_id) DO UPDATE SET account_id = excluded.account_id`,
      )
      .bind(server.server_id, deviceId, account.id, now),
  );
  await runtime.db.batch(statements);

  const used = await usageToday(runtime.db, account.id, now);
  return json({ ok: true, device_id: deviceId, remaining: Math.max(0, effective.limits.push_per_day - used) });
};

export const deleteDevice: RouteHandler = async (request, env, _ctx, params) => {
  validateUuid(params.device_id);
  const runtime = createRuntime(env);
  const url = new URL(request.url);
  const body = new Uint8Array();
  const { server, account } = await authenticateSigned(runtime, request, "DELETE", url.pathname, body);
  const binding = await runtime.db
    .prepare("SELECT 1 AS present FROM bindings WHERE server_id = ? AND device_id = ? AND account_id = ?")
    .bind(server.server_id, params.device_id, account.id)
    .first();
  if (binding) {
    await runtime.db.batch([
      runtime.db.prepare("DELETE FROM bindings WHERE server_id = ? AND device_id = ?").bind(server.server_id, params.device_id),
      runtime.db
        .prepare(
          `DELETE FROM devices
           WHERE device_id = ? AND account_id = ?
             AND NOT EXISTS (SELECT 1 FROM bindings WHERE device_id = ?)`,
        )
        .bind(params.device_id, account.id, params.device_id),
    ]);
    return new Response(null, { status: 204 });
  }
  const known = await runtime.db
    .prepare("SELECT 1 AS present FROM devices WHERE device_id = ? AND account_id = ?")
    .bind(params.device_id, account.id)
    .first();
  if (known) throw ApiError.notFound("device_not_found", "this server is not bound to the device");
  return new Response(null, { status: 204 });
};
