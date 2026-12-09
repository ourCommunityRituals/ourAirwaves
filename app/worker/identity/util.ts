/** Small shared helpers for the identity service. No secret is ever compared with == or ===. */
const enc = new TextEncoder();

export const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
export const randHex = (n: number) => hex(rand(n));
export const sha256 = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
export const sha256b64 = async (s: string) => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));

/** Constant-time string comparison (length is folded in, never short-circuits on content). */
export const same = (a: string, b: string, steps?: { n: number }) => {
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    if (steps) steps.n++;
  }
  return d === 0;
};
/** Marks the compare as one that does not stop at the first different byte. */
(same as any).constantTime = true;
