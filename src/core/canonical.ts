/**
 * Canonical JSON and SHA-256 fingerprints, using Web Crypto so the same code runs in Executor's
 * workerd runtime and in Node tests.
 */

/** Sort object keys recursively and drop `undefined`, so equal values serialize identically. */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) out[key] = canonicalize(child);
    }
    return out;
  }
  return value;
}

/** Canonical JSON text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (const byte of view) out += HEX[byte];
  return out;
}

/** SHA-256 of a string, as lowercase hex. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return toHex(digest);
}

/** SHA-256 of a value's canonical JSON. */
export async function fingerprint(value: unknown): Promise<string> {
  return sha256Hex(canonicalJson(value));
}

/** 32 random bytes as hex, for single-use tokens. */
export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}
