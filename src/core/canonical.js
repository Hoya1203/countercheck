// Canonical JSON + hashing. Browser-safe: uses WebCrypto only, so the same
// module runs in Node 20+, in a Service Worker and in the demo page.

export function canonicalJSON(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
  const keys = Object.keys(value).sort();
  const body = keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`)
    .join(',');
  return `{${body}}`;
}

export function sha256HexSyncPlaceholder() {
  throw new Error('sha256Hex is async: use await sha256Hex(text)');
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function digestOf(value) {
  return sha256Hex(canonicalJSON(value));
}

export function shortHash(hex, len = 12) {
  return `${hex.slice(0, len)}…`;
}
