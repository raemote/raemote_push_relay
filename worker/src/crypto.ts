import { ApiError } from "./errors";
import { b64urlEncode, decodeLowerHex, hexEncode } from "./protocol";

const TOKEN_AAD = new TextEncoder().encode("raemote-apns-token-v1");

interface ImportedKeys {
  aes: CryptoKey;
  hmac: CryptoKey;
}

const keyCache = new Map<string, Promise<ImportedKeys>>();

async function importKeys(hex: string): Promise<ImportedKeys> {
  const bytes = decodeLowerHex(hex);
  if (bytes.length !== 32) throw new Error("relay master key must be 32 bytes (64 hex characters)");
  const [aes, hmac] = await Promise.all([
    crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]),
    crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
  ]);
  return { aes, hmac };
}

export class MasterKey {
  private constructor(readonly hex: string) {}

  static fromHex(value: string): MasterKey {
    const hex = value.trim();
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      throw new Error("relay master key must be 64 lowercase hex characters");
    }
    return new MasterKey(hex);
  }

  private keys(): Promise<ImportedKeys> {
    let pending = keyCache.get(this.hex);
    if (!pending) {
      pending = importKeys(this.hex);
      keyCache.set(this.hex, pending);
    }
    return pending;
  }

  async encryptToken(token: string): Promise<ArrayBuffer> {
    const { aes } = await this.keys();
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: TOKEN_AAD },
      aes,
      new TextEncoder().encode(token),
    );
    const out = new Uint8Array(nonce.length + ciphertext.byteLength);
    out.set(nonce, 0);
    out.set(new Uint8Array(ciphertext), nonce.length);
    return out.buffer;
  }

  async decryptToken(stored: ArrayBuffer | Uint8Array): Promise<string> {
    const bytes = stored instanceof Uint8Array ? stored : new Uint8Array(stored);
    if (bytes.length < 12 + 16) throw new Error("stored APNs token is truncated");
    const { aes } = await this.keys();
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: TOKEN_AAD },
      aes,
      bytes.slice(12),
    );
    return new TextDecoder().decode(plaintext);
  }

  async fingerprint(token: string): Promise<string> {
    const { hmac } = await this.keys();
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(token)));
    return hexEncode(mac.slice(0, 16));
  }
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return hexEncode(new Uint8Array(digest));
}

export function randomToken(): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

export function requireMasterKey(value: string | undefined): MasterKey {
  if (!value) throw new Error("RELAY_MASTER_KEY secret is required");
  return MasterKey.fromHex(value);
}

export function internalCryptoError(message: string): ApiError {
  return new ApiError(500, "internal", message);
}
