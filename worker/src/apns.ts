import { b64urlEncode } from "./protocol";

export type ApnsEnvironment = "development" | "production";

export interface ApnsTarget {
  token: string;
  topic: string;
  environment: ApnsEnvironment;
}

export interface ApnsReceipt {
  apns_id: string;
}

export type ApnsFailure =
  | { kind: "invalid_token"; reason: string }
  | { kind: "payload_too_large" }
  | { kind: "rejected"; status: number; reason: string }
  | { kind: "unavailable"; status: number; reason: string; retry_after?: number };

export type ApnsResult = { ok: true; receipt: ApnsReceipt } | { ok: false; failure: ApnsFailure };

export interface ApnsSender {
  send(target: ApnsTarget, payload: Uint8Array<ArrayBuffer>, exp: number, collapse: string | null, apnsId: string): Promise<ApnsResult>;
}

interface ProviderToken {
  value: string;
  expiresAt: number;
}

const tokenCache = new Map<string, ProviderToken>();
const keyCache = new Map<string, CryptoKey>();

const PROVIDER_TOKEN_TTL_MS = 40 * 60 * 1000;
const APNS_TIMEOUT_MS = 10_000;

export function parseEnvironment(value: string): ApnsEnvironment {
  if (value === "development" || value === "production") return value;
  throw new Error("environment must be development or production");
}

function host(environment: ApnsEnvironment): string {
  return environment === "production" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com";
}

function keyCacheKey(p8: string, keyId: string, teamId: string): string {
  return `${teamId}:${keyId}:${p8.slice(0, 32)}:${p8.slice(-32)}`;
}

async function importProviderKey(p8: string): Promise<CryptoKey> {
  const cacheKey = p8;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;
  const body = p8.replace(/-----BEGIN PRIVATE KEY-----/g, "").replace(/-----END PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  keyCache.set(cacheKey, key);
  return key;
}

export class RealApnsSender implements ApnsSender {
  private readonly p8: string;
  private readonly keyId: string;
  private readonly teamId: string;
  private readonly environment: ApnsEnvironment;

  constructor(p8: string, keyId: string, teamId: string, environment: ApnsEnvironment) {
    this.p8 = p8;
    this.keyId = keyId;
    this.teamId = teamId;
    this.environment = environment;
  }

  private async providerToken(forceRefresh: boolean): Promise<string> {
    const cacheKey = keyCacheKey(this.p8, this.keyId, this.teamId);
    const now = Date.now();
    const cached = tokenCache.get(cacheKey);
    if (!forceRefresh && cached && cached.expiresAt > now) return cached.value;

    const key = await importProviderKey(this.p8);
    const header = b64urlEncode(new TextEncoder().encode(JSON.stringify({ alg: "ES256", kid: this.keyId })));
    const payload = b64urlEncode(new TextEncoder().encode(JSON.stringify({ iss: this.teamId, iat: Math.floor(now / 1000) })));
    const signingInput = `${header}.${payload}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      new TextEncoder().encode(signingInput),
    );
    const value = `${signingInput}.${b64urlEncode(new Uint8Array(signature))}`;
    tokenCache.set(cacheKey, { value, expiresAt: now + PROVIDER_TOKEN_TTL_MS });
    return value;
  }

  async send(
    target: ApnsTarget,
    payload: Uint8Array<ArrayBuffer>,
    exp: number,
    collapse: string | null,
    apnsId: string,
  ): Promise<ApnsResult> {
    if (target.environment !== this.environment) {
      return {
        ok: false,
        failure: {
          kind: "unavailable",
          status: 0,
          reason: "device environment does not match this relay",
        },
      };
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      let providerToken: string;
      try {
        providerToken = await this.providerToken(attempt > 0);
      } catch (error) {
        console.error("APNs provider token failed", error);
        return { ok: false, failure: { kind: "unavailable", status: 0, reason: "provider token unavailable" } };
      }

      const headers: Record<string, string> = {
        authorization: `bearer ${providerToken}`,
        "apns-topic": target.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(exp),
        "apns-id": apnsId,
        "content-type": "application/json",
      };
      if (collapse) headers["apns-collapse-id"] = collapse;

      let response: Response;
      try {
        response = await fetch(`${host(this.environment)}/3/device/${encodeURIComponent(target.token)}`, {
          method: "POST",
          headers,
          body: payload,
          redirect: "manual",
          signal: AbortSignal.timeout(APNS_TIMEOUT_MS),
        });
      } catch (error) {
        return {
          ok: false,
          failure: { kind: "unavailable", status: 0, reason: String(error), retry_after: 5 },
        };
      }

      const status = response.status;
      const responseId = response.headers.get("apns-id") ?? apnsId;
      const retryAfterText = response.headers.get("retry-after");
      const retryAfter = retryAfterText && /^\d+$/.test(retryAfterText) ? Number(retryAfterText) : undefined;
      const text = await response.text();
      let reason = `HTTP ${status}`;
      if (text) {
        try {
          const parsed = JSON.parse(text) as { reason?: unknown };
          if (typeof parsed.reason === "string") reason = parsed.reason;
        } catch {
          reason = text.slice(0, 200);
        }
      }
      if (status === 200) return { ok: true, receipt: { apns_id: responseId } };
      if (status === 403 && reason === "ExpiredProviderToken" && attempt === 0) continue;

      if (status === 410 || (status === 400 && reason === "BadDeviceToken")) {
        return { ok: false, failure: { kind: "invalid_token", reason } };
      }
      if (status === 413) return { ok: false, failure: { kind: "payload_too_large" } };
      if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
        return { ok: false, failure: { kind: "unavailable", status, reason, retry_after: retryAfter ?? 5 } };
      }
      if (status === 403) return { ok: false, failure: { kind: "unavailable", status, reason } };
      return { ok: false, failure: { kind: "rejected", status, reason } };
    }
    return { ok: false, failure: { kind: "unavailable", status: 0, reason: "APNs retry loop exhausted" } };
  }
}

export class MissingApnsSender implements ApnsSender {
  async send(): Promise<ApnsResult> {
    return { ok: false, failure: { kind: "unavailable", status: 0, reason: "APNs provider is not configured" } };
  }
}

export class MockApnsSender implements ApnsSender {
  readonly sent: Array<{ target: ApnsTarget; payload: Uint8Array<ArrayBuffer>; exp: number; collapse: string | null; apnsId: string }> = [];

  constructor(private readonly status = 200, private readonly reason = "") {}

  async send(target: ApnsTarget, payload: Uint8Array<ArrayBuffer>, exp: number, collapse: string | null, apnsId: string): Promise<ApnsResult> {
    this.sent.push({ target, payload, exp, collapse, apnsId });
    if (this.status === 200) return { ok: true, receipt: { apns_id: apnsId } };
    if (this.status === 410) return { ok: false, failure: { kind: "invalid_token", reason: this.reason || "Unregistered" } };
    if (this.status === 400 && (this.reason || "BadDeviceToken") === "BadDeviceToken") {
      return { ok: false, failure: { kind: "invalid_token", reason: "BadDeviceToken" } };
    }
    if (this.status === 413) return { ok: false, failure: { kind: "payload_too_large" } };
    if ([429, 500, 502, 503, 504].includes(this.status)) {
      return { ok: false, failure: { kind: "unavailable", status: this.status, reason: this.reason || "ServiceUnavailable", retry_after: 5 } };
    }
    return { ok: false, failure: { kind: "rejected", status: this.status, reason: this.reason || "Rejected" } };
  }
}

export function createApnsSender(
  p8: string | undefined,
  keyId: string | undefined,
  teamId: string | undefined,
  environment: ApnsEnvironment,
): ApnsSender {
  if (p8 && keyId && teamId) return new RealApnsSender(p8, keyId, teamId, environment);
  return new MissingApnsSender();
}
