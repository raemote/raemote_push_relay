import { describe, expect, it } from "vitest";
import {
  MAX_EXPIRY_SECS,
  b64urlDecode,
  b64urlEncode,
  decodeLowerHex,
  namespacedCollapseAsync,
  requestCanonical,
  sha256Hex,
  validatePushBody,
  type PushBody,
} from "../src/protocol";

const FROZEN_BODY = '{"v":1,"id":"7c0b83b2-9a1d-4b2e-8f3a-2f6d1f4b5c6e","device_id":"8b0d6b1e-4a2f-4f5b-9b3e-2a5c1f7d9e10","key_id":"a1b2c3d4e5f60708","nonce":"EBESExQVFhcYGRob","ct":"75QDLOR2mZDuEBh9_BGGlrs3cKOA3Z_gOvRtWOKpBwqYaIqSrgBKUeXx5b0Sd0xE3MfFdUHEqF3eWPMbVDKdiE6PTSLv1VCrgzXSJGC3ULNYgM8srDYvb_ViOphVIeTut8u6CHohUEZqu9HYuq9VqQSaHxAhYLDQIuxTR7fNTC687FQoFxsWbuAxysA1yVy_LlJbtwK57i5Z3Q","exp":1760003600,"collapse":null,"priority":"normal"}';
const FROZEN_NODE = "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";

function pushBody(overrides: Partial<PushBody> = {}): PushBody {
  return {
    v: 1,
    id: "7c0b83b2-9a1d-4b2e-8f3a-2f6d1f4b5c6e",
    device_id: "8b0d6b1e-4a2f-4f5b-9b3e-2a5c1f7d9e10",
    key_id: "a1b2c3d4e5f60708",
    nonce: "EBESExQVFhcYGRob",
    ct: "75QDLOR2mZDuEBh9_BGGlrs3cKOA3Z_gOvRtWOKpBwqYaIqSrgBKUeXx5b0Sd0xE3MfFdUHEqF3eWPMbVDKdiE6PTSLv1VCrgzXSJGC3ULNYgM8srDYvb_ViOphVIeTut8u6CHohUEZqu9HYuq9VqQSaHxAhYLDQIuxTR7fNTC687FQoFxsWbuAxysA1yVy_LlJbtwK57i5Z3Q",
    exp: 1760003600,
    collapse: null,
    priority: "normal",
    ...overrides,
  };
}

describe("push relay protocol", () => {
  it("keeps the frozen signature vector compatible", async () => {
    const bytes = new TextEncoder().encode(FROZEN_BODY);
    expect(await sha256Hex(bytes)).toBe(
      "e61d54d52a613563b978c33bfeb279f549e2cc952c33e31905ccf96ae8c62485",
    );
    const canonical = await requestCanonical(
      FROZEN_NODE,
      "POST",
      "/v1/push",
      1760000000,
      "EBESExQVFhcYGRob",
      bytes,
    );
    const publicKey = await crypto.subtle.importKey(
      "raw",
      decodeLowerHex(FROZEN_NODE),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const signature = b64urlDecode(
      "xBl_lS3AHRahEOZbG5XAw2UyogTy0_yx6Um9XO86J2R6a7jmGYG-eS4z2p9FiIH-83ymjWMUz_oFrGNx5VXVDg",
    );
    await expect(
      crypto.subtle.verify(
        { name: "Ed25519" },
        publicKey,
        signature,
        new TextEncoder().encode(canonical),
      ),
    ).resolves.toBe(true);
  });

  it("namespaces and bounds collapse ids", async () => {
    const short = await namespacedCollapseAsync(FROZEN_NODE, "build");
    expect(short).toBe("03a107bf-build");
    const long = await namespacedCollapseAsync(FROZEN_NODE, "x".repeat(200));
    expect(long.length).toBeLessThanOrEqual(64);
    const other = await namespacedCollapseAsync(FROZEN_NODE, `${"x".repeat(199)}y`);
    expect(long).not.toBe(other);
  });

  it("rejects expired and oversized envelope metadata", () => {
    expect(() => validatePushBody(pushBody(), 1760000000)).not.toThrow();
    expect(() => validatePushBody(pushBody(), 1760003601)).toThrow();
    expect(() =>
      validatePushBody(pushBody({ exp: 1760000000 + MAX_EXPIRY_SECS + 1 }), 1760000000),
    ).toThrow();
    expect(() => validatePushBody(pushBody({ priority: "high" }), 1760000000)).toThrow();
  });

  it("round-trips base64url", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(Array.from(b64urlDecode(b64urlEncode(bytes)))).toEqual(Array.from(bytes));
  });
});
