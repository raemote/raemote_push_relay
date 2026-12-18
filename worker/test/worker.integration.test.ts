import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { hashToken } from "../src/crypto";
import { b64urlEncode, hexEncode, requestCanonical } from "../src/protocol";
import type { Env } from "../src/types";
import { TestD1 } from "./d1";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const SERVER_ID = "22222222-2222-4222-8222-222222222222";
const SERVER_TOKEN = "test-server-token";
const ADMIN_TOKEN = "admin-token-at-least-16";
const MASTER_KEY = "11".repeat(32);
const TOPIC = "top.raemote.connector";
const ENCODER = new TextEncoder();

interface Harness {
  db: TestD1;
  env: Env;
  node: string;
  privateKey: CryptoKey;
}

async function setup(options: { apnsStatus?: number; apnsEnvironment?: Env["APNS_ENVIRONMENT"] } = {}): Promise<Harness> {
  const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicRaw = await crypto.subtle.exportKey("raw", keyPair.publicKey);
  const node = hexEncode(new Uint8Array(publicRaw));
  const db = new TestD1();
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      "INSERT INTO accounts (id, plan, status, valid_until, suspended, created_at) VALUES (?, 'free', 'active', NULL, 0, ?)",
    )
    .bind(ACCOUNT_ID, now)
    .run();
  await db
    .prepare(
      "INSERT INTO servers (server_id, account_id, node, token_hash, created_at, revoked) VALUES (?, ?, ?, ?, ?, 0)",
    )
    .bind(SERVER_ID, ACCOUNT_ID, node, await hashToken(SERVER_TOKEN), now)
    .run();
  const env = {
    DB: db as unknown as D1Database,
    APNS_TOPIC: TOPIC,
    APNS_ENVIRONMENT: options.apnsEnvironment ?? "development",
    APNS_MODE: "mock",
    APNS_MOCK_STATUS: String(options.apnsStatus ?? 200),
    RELAY_MASTER_KEY: MASTER_KEY,
    RELAY_ADMIN_TOKEN: ADMIN_TOKEN,
  } as Env;
  return { db, env, node, privateKey: keyPair.privateKey };
}

async function call(env: Env, request: Request): Promise<Response> {
  return worker.fetch(request, env, {} as ExecutionContext);
}

async function signedRequest(
  harness: Harness,
  method: string,
  path: string,
  body: unknown,
  nonceByte: number,
): Promise<Request> {
  const bytes: Uint8Array<ArrayBuffer> =
    body === undefined ? new Uint8Array(new ArrayBuffer(0)) : ENCODER.encode(JSON.stringify(body));
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = b64urlEncode(new Uint8Array(16).fill(nonceByte));
  const canonical = await requestCanonical(harness.node, method, path, timestamp, nonce, bytes);
  const signature = await crypto.subtle.sign("Ed25519", harness.privateKey, ENCODER.encode(canonical));
  const headers = new Headers({
    authorization: `Bearer ${SERVER_TOKEN}`,
    "x-raemote-node": harness.node,
    "x-raemote-timestamp": String(timestamp),
    "x-raemote-nonce": nonce,
    "x-raemote-signature": b64urlEncode(new Uint8Array(signature)),
    "content-type": "application/json",
  });
  return new Request(`https://relay.test${path}`, {
    method,
    headers,
    body: bytes.length > 0 ? bytes : undefined,
  });
}

function adminRequest(env: Env, method: string, path: string, body?: unknown): Request {
  const headers = new Headers({ authorization: `Bearer ${ADMIN_TOKEN}` });
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    bytes = ENCODER.encode(JSON.stringify(body));
  }
  return new Request(`https://relay.test${path}`, { method, headers, body: bytes });
}

async function json(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

async function registerDevice(
  harness: Harness,
  nonceByte: number,
  environment: "development" | "production" = "development",
  apnsToken = "aabbcc",
): Promise<string> {
  const response = await call(
    harness.env,
    await signedRequest(
      harness,
      "POST",
      "/v1/devices",
      { apns_token: apnsToken, environment, topic: TOPIC },
      nonceByte,
    ),
  );
  expect(response.status).toBe(200);
  const body = await json(response);
  expect(body.remaining).toBe(500);
  return body.device_id as string;
}

function pushBody(deviceId: string, id = "7c0b83b2-9a1d-4b2e-8f3a-2f6d1f4b5c6e") {
  return {
    v: 1,
    id,
    device_id: deviceId,
    key_id: "a1b2c3d4e5f60708",
    nonce: "EBESExQVFhcYGRob",
    ct: "75QDLOR2mZDuEBh9_BGGlrs3cKOA3Z_gOvRtWOKpBwqYaIqSrgBKUeXx5b0Sd0xE3MfFdUHEqF3eWPMbVDKdiE6PTSLv1VCrgzXSJGC3ULNYgM8srDYvb_ViOphVIeTut8u6CHohUEZqu9HYuq9VqQSaHxAhYLDQIuxTR7fNTC687FQoFxsWbuAxysA1yVy_LlJbtwK57i5Z3Q",
    exp: Math.floor(Date.now() / 1000) + 600,
    collapse: "build",
    priority: "normal",
  };
}

describe("push relay worker", () => {
  it("serves health and the signed device-to-push flow", async () => {
    const harness = await setup();
    const health = await call(harness.env, new Request("https://relay.test/healthz"));
    expect(health.status).toBe(200);
    expect((await json(health)).ok).toBe(true);

    const deviceId = await registerDevice(harness, 1);
    const response = await call(
      harness.env,
      await signedRequest(harness, "POST", "/v1/push", pushBody(deviceId), 2),
    );
    expect(response.status).toBe(200);
    const pushed = await json(response);
    expect(pushed.ok).toBe(true);
    expect(pushed.remaining).toBe(499);

    const usageResponse = await call(
      harness.env,
      await signedRequest(harness, "GET", "/v1/usage", undefined, 3),
    );
    expect(usageResponse.status).toBe(200);
    const usage = await json(usageResponse);
    expect(usage.used).toBe(1);
    expect(usage.remaining).toBe(499);

    const deleteResponse = await call(
      harness.env,
      await signedRequest(harness, "DELETE", `/v1/devices/${deviceId}`, undefined, 4),
    );
    expect(deleteResponse.status).toBe(204);
  });

  it("replays a duplicate message id without spending quota", async () => {
    const harness = await setup();
    const deviceId = await registerDevice(harness, 10);
    const body = pushBody(deviceId);
    for (const nonce of [20, 21]) {
      const response = await call(
        harness.env,
        await signedRequest(harness, "POST", "/v1/push", body, nonce),
      );
      expect(response.status).toBe(200);
    }
    const usageResponse = await call(
      harness.env,
      await signedRequest(harness, "GET", "/v1/usage", undefined, 22),
    );
    expect((await json(usageResponse)).used).toBe(1);
  });

  it("provisions, rotates, revokes, and deletes accounts through the admin API", async () => {
    const harness = await setup();
    const validUntil = Math.floor(Date.now() / 1000) + 3600;
    const account = "44444444-4444-4444-8444-444444444444";
    const adminNode = "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";

    const plans = await call(harness.env, adminRequest(harness.env, "GET", "/v1/admin/plans"));
    expect(plans.status).toBe(200);
    expect((await json(plans)).plans.pro.push_per_day).toBe(5000);

    const upsert = await call(
      harness.env,
      adminRequest(harness.env, "PUT", `/v1/admin/accounts/${account}`, {
        plan: "pro",
        status: "active",
        valid_until: validUntil,
      }),
    );
    expect(upsert.status).toBe(200);

    const issue = await call(
      harness.env,
      adminRequest(
        harness.env,
        "POST",
        `/v1/admin/accounts/${account}/servers/${adminNode}/credential`,
        { rotate: false },
      ),
    );
    expect(issue.status).toBe(200);
    const issued = await json(issue);
    expect(issued.server_token.length).toBeGreaterThan(0);

    const rotate = await call(
      harness.env,
      adminRequest(
        harness.env,
        "POST",
        `/v1/admin/accounts/${account}/servers/${adminNode}/credential`,
        { rotate: true },
      ),
    );
    expect(rotate.status).toBe(200);
    const rotated = await json(rotate);
    expect(rotated.rotated).toBe(true);
    expect(rotated.server_id).toBe(issued.server_id);

    const revoke = await call(
      harness.env,
      adminRequest(harness.env, "DELETE", `/v1/admin/accounts/${account}/servers/${adminNode}`),
    );
    expect(revoke.status).toBe(200);
    expect((await json(revoke)).revoked).toBe(true);

    const revokeAgain = await call(
      harness.env,
      adminRequest(harness.env, "DELETE", `/v1/admin/accounts/${account}/servers/${adminNode}`),
    );
    expect((await json(revokeAgain)).revoked).toBe(false);

    const deleted = await call(
      harness.env,
      adminRequest(harness.env, "DELETE", `/v1/admin/accounts/${account}`),
    );
    expect(deleted.status).toBe(200);
    expect((await json(deleted)).deleted).toBe(true);
  });

  it("reflects plan changes and account suspension in the server entitlement", async () => {
    const harness = await setup();
    const path = `/v1/servers/${SERVER_ID}/entitlement`;
    const free = await call(harness.env, await signedRequest(harness, "POST", path, undefined, 40));
    expect(free.status).toBe(200);
    expect((await json(free)).limits.push_per_day).toBe(500);

    const validUntil = Math.floor(Date.now() / 1000) + 3600;
    await harness.db
      .prepare("UPDATE accounts SET plan = 'pro', status = 'active', valid_until = ? WHERE id = ?")
      .bind(validUntil, ACCOUNT_ID)
      .run();
    const pro = await call(harness.env, await signedRequest(harness, "POST", path, undefined, 41));
    const snapshot = await json(pro);
    expect(snapshot.plan).toBe("pro");
    expect(snapshot.limits.push_per_day).toBe(5000);
    expect(snapshot.valid_until).toBe(validUntil);

    await harness.db
      .prepare("UPDATE accounts SET suspended = 1 WHERE id = ?")
      .bind(ACCOUNT_ID)
      .run();
    const suspended = await call(harness.env, await signedRequest(harness, "POST", path, undefined, 42));
    expect(suspended.status).toBe(403);
    expect((await json(suspended)).error).toBe("account_suspended");
  });

  it("returns 429 when the daily quota is exhausted", async () => {
    const harness = await setup();
    const deviceId = await registerDevice(harness, 50);
    const day = new Date().toISOString().slice(0, 10);
    await harness.db
      .prepare("INSERT INTO usage (account_id, day, count) VALUES (?, ?, 500)")
      .bind(ACCOUNT_ID, day)
      .run();
    const response = await call(
      harness.env,
      await signedRequest(harness, "POST", "/v1/push", pushBody(deviceId), 51),
    );
    expect(response.status).toBe(429);
    expect((await json(response)).error).toBe("quota_exceeded");
  });

  it("deletes the binding when APNs reports an invalid token", async () => {
    const harness = await setup({ apnsStatus: 410 });
    const deviceId = await registerDevice(harness, 30);
    const response = await call(
      harness.env,
      await signedRequest(harness, "POST", "/v1/push", pushBody(deviceId), 31),
    );
    expect(response.status).toBe(410);
    expect((await json(response)).error).toBe("device_gone");
    const row = await harness.db.prepare("SELECT COUNT(*) AS count FROM bindings").first<{ count: number }>();
    expect(row?.count).toBe(0);
  });

  it("rejects device tokens for the other APNs environment", async () => {
    const harness = await setup({ apnsEnvironment: "development" });
    const response = await call(
      harness.env,
      await signedRequest(
        harness,
        "POST",
        "/v1/devices",
        { apns_token: "ddeeff", environment: "production", topic: TOPIC },
        80,
      ),
    );
    expect(response.status).toBe(400);
    expect((await json(response)).message).toContain("development");
  });

  it("accepts both APNs environments when configured for both", async () => {
    const harness = await setup({ apnsEnvironment: "both" });
    const devDevice = await registerDevice(harness, 81, "development", "aabbcc");
    const prodDevice = await registerDevice(harness, 82, "production", "ddeeff");
    expect(devDevice).not.toBe(prodDevice);
    for (const [index, [deviceId, nonce]] of ([[devDevice, 83], [prodDevice, 84]] as const).entries()) {
      const id = `7c0b83b2-9a1d-4b2e-8f3a-2f6d1f4b5c9${index}`;
      const response = await call(
        harness.env,
        await signedRequest(harness, "POST", "/v1/push", pushBody(deviceId, id), nonce),
      );
      expect(response.status).toBe(200);
    }
  });

  it("rate-limits bursts per device", async () => {
    const harness = await setup();
    const deviceId = await registerDevice(harness, 60);
    for (let i = 0; i < 5; i++) {
      const id = `7c0b83b2-9a1d-4b2e-8f3a-2f6d1f4b5c${String(i).padStart(2, "0")}`;
      const response = await call(
        harness.env,
        await signedRequest(harness, "POST", "/v1/push", pushBody(deviceId, id), 61 + i),
      );
      expect(response.status).toBe(200);
    }
    const limited = await call(
      harness.env,
      await signedRequest(
        harness,
        "POST",
        "/v1/push",
        pushBody(deviceId, "7c0b83b2-9a1d-4b2e-8f3a-2f6d1f4b5cff"),
        70,
      ),
    );
    expect(limited.status).toBe(429);
    expect((await json(limited)).error).toBe("rate_limited");
  });
});
