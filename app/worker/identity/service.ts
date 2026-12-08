/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * OW-side sign-in service (ADR-018 Decision 12, requirements R1, R3, R5, R6).
 *
 * A library with an injected clock, mailer, notifier and store. It is NOT wired
 * to any route yet, and holds its rows in memory; routes and D1 come with the
 * next build step. It answers { ok: true, ... } or { ok: false, rule } and never
 * says more than the rule id.
 *
 * Seams to know about:
 *  - deps.verifyCredential decides whether a passkey proof is good. Real WebAuthn
 *    checking is R11 (wave 2); until then the default accepts only the marker
 *    { proof: 'valid' }, which is why nothing may call this from a route.
 *  - recovery.completeOwner is the effect of finishing an owner recovery (stamp,
 *    sessions). A route must call recovery.complete, which enforces the delay.
 *  - debug.dumpStore returns the stored rows (hashes only for secrets) for tests.
 */
import { DEFAULT_CLIENTS } from './clients';
import { verifyToken, ISSUERS } from './token-verifier';

const ACCESS_TTL = 600;
const CODE_TTL = 60;
const LINK_TTL = 900;
const OWNER_DELAY = 24 * 60 * 60;
const FAILED_ATTEMPTS = 5;
const STAMP_CACHE_SECONDS = 60;
const BACKUP_CODES_PER_SET = 10;

const enc = new TextEncoder();
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const randHex = (n: number) => hex(rand(n));
const sha256 = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
const sha256b64 = async (s: string) => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
const same = (a: string, b: string) => {
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
};
const no = (rule: string) => ({ ok: false as const, rule });
const present = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** The address bucket for a limit key: IPv4 /24, IPv6 /64, anything else as is. */
function addressBucket(address: string): string {
  if (address.includes(':')) {
    const parts = address.toLowerCase().split('::')[0]!.split(':');
    return `v6:${parts.slice(0, 4).map((p) => p.replace(/^0+(?=.)/, '')).join(':')}`;
  }
  const p = address.split('.');
  return p.length === 4 ? `v4:${p.slice(0, 3).join('.')}` : `raw:${address}`;
}

export function createIdentityService(deps: any): any {
  const clock: { now(): number } = deps.clock;
  const sleep: (ms: number) => Promise<void> = deps.sleep ?? (async () => {});
  const mailer = deps.mailer;
  const notifier = deps.notifier;
  const limitStore: { down?: boolean } = deps.limitStore ?? {};
  const clients = deps.clients ?? DEFAULT_CLIENTS;
  const verifyCredential =
    deps.verifyCredential ?? ((cred: any) => cred?.kind === 'passkey' && cred?.proof === 'valid');
  const issuer = deps.issuer ?? ISSUERS.ow;

  // ---- rows ----
  const accounts = new Map<string, any>();
  const bySub = new Map<string, string>();
  const erased = new Set<string>();
  const stamps = new Map<string, number>();
  const stampCache = new Map<string, { at: number; value: number | undefined }>();
  const codes = new Map<string, any>();
  const families = new Map<string, any>();
  const refreshIndex = new Map<string, string>();
  const links = new Map<string, any>();
  const backupSets = new Map<string, any[]>();
  const backupGeneration = new Map<string, number>();
  const pendingOwner = new Map<string, number>();
  const counts = new Map<string, number>();

  // ---- signing key (replaced by a configured key in the hosting app) ----
  const kid = deps.signingKid ?? 'ow-1';
  const keyReady: Promise<{ priv: CryptoKey; jwk: JsonWebKey }> = (async () => {
    if (deps.signingKey) return deps.signingKey;
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    return { priv: pair.privateKey, jwk: (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey };
  })();

  const account = (ref: unknown) => {
    if (!present(ref)) return undefined;
    return accounts.get(ref) ?? accounts.get(bySub.get(ref) ?? '');
  };
  const stampOf = (sub: string) => stamps.get(sub);
  const setStamp = (sub: string, at: number) => {
    stamps.set(sub, Math.max(at, stamps.get(sub) ?? 0));
    stampCache.delete(sub);
  };
  const readStamp = (sub: string) => {
    const hit = stampCache.get(sub);
    if (hit && clock.now() - hit.at < STAMP_CACHE_SECONDS) return hit.value;
    const value = stamps.get(sub);
    stampCache.set(sub, { at: clock.now(), value });
    return value;
  };
  /** A new token is issued at least one second after any stamp (contract step 5). */
  const issueTime = (sub: string) => Math.max(clock.now(), (stampOf(sub) ?? -Infinity) + 1);

  async function signJwt(claims: Record<string, unknown>) {
    const { priv } = await keyReady;
    const input = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid })))}.${b64url(enc.encode(JSON.stringify(claims)))}`;
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, enc.encode(input)));
    return `${input}.${b64url(sig)}`;
  }

  async function issueAccess(acct: any, app: string, iat: number) {
    const claims: Record<string, unknown> = {
      iss: issuer, aud: app, sub: acct.sub,
      ...(acct.brand ? { brand: acct.brand, role: acct.role } : {}),
      ...(acct.designations?.length ? { designations: acct.designations } : {}),
      iat, nbf: iat, exp: iat + ACCESS_TTL, jti: randHex(16),
    };
    return signJwt(claims);
  }

  async function newRefresh(family: any, iat: number) {
    const token = b64url(rand(32));
    const h = await sha256(token);
    family.current = h;
    family.used ??= new Set<string>();
    family.issuedAt.set(h, iat);
    refreshIndex.set(h, family.id);
    return token;
  }

  // ---- limiter: reserve a slot before any await, refund on success (R6) ----
  const limitKey = (accountId: string, address: string) => `${accountId}|${addressBucket(address)}`;
  function reserve(key: string): 'ok' | 'limit' | 'down' {
    if (limitStore.down) return 'down';
    const n = counts.get(key) ?? 0;
    if (n >= FAILED_ATTEMPTS) return 'limit';
    counts.set(key, n + 1);
    return 'ok';
  }
  const refund = (key: string) => counts.set(key, Math.max(0, (counts.get(key) ?? 1) - 1));

  // A stamp refuses every older access token, refresh token and session by itself (contract step 5).
  const stampEvent = async (sub: string) => {
    setStamp(sub, clock.now());
  };

  const service = {
    accounts: {
      async create(a: any) {
        const existing = account(a?.id);
        if (existing) return { ok: true, sub: existing.sub };
        const sub = randHex(16);
        const row = {
          id: a.id, sub, brand: a.brand, role: a.role, designations: a.designations ?? [],
          addresses: [...(a.addresses ?? [])], passkeys: [...(a.passkeys ?? [])],
        };
        accounts.set(a.id, row);
        bySub.set(sub, a.id);
        return { ok: true, sub };
      },
    },

    signIn: {
      async start(a: any) {
        if (a?.responseType !== 'code') return no('r3.code_flow_only');
        const client = clients[a?.clientId];
        if (!client || a.redirectUri !== client.redirect) return no('r3.redirect_exact');
        if (!present(a.state)) return no('r3.state');
        if (!present(a.nonce)) return no('r3.nonce');
        if (!present(a.codeChallenge) || a.codeChallengeMethod !== 'S256') return no('r3.pkce');
        const acct = account(a.accountId);
        if (!acct || erased.has(acct.id)) return no('r3.account');
        const code = b64url(rand(32));
        codes.set(await sha256(code), {
          clientId: a.clientId, redirectUri: a.redirectUri, challenge: a.codeChallenge,
          state: a.state, nonce: a.nonce, accountId: acct.id, issuedAt: clock.now(), used: false,
        });
        return { ok: true, code };
      },

      async exchange(a: any) {
        const row = codes.get(await sha256(String(a?.code ?? '')));
        if (!row) return no('r3.code_unknown');
        if (row.used) return no('r3.code_used');
        if (clock.now() - row.issuedAt >= CODE_TTL) return no('r3.code_expired');
        if (a.clientId !== row.clientId || a.redirectUri !== row.redirectUri) return no('r3.code_binding');
        if (a.state !== row.state) return no('r3.state');
        if (!present(a.codeVerifier) || !same(await sha256b64(a.codeVerifier), row.challenge)) return no('r3.pkce');
        row.used = true;
        const acct = account(row.accountId);
        if (!acct) return no('r1.erased');
        const iat = issueTime(acct.sub);
        const family = { id: randHex(16), sub: acct.sub, app: clients[row.clientId].app, ended: false, issuedAt: new Map<string, number>() };
        families.set(family.id, family);
        const refreshToken = await newRefresh(family, iat);
        return {
          ok: true, sub: acct.sub, sessionId: family.id, nonce: row.nonce, expiresIn: ACCESS_TTL,
          accessToken: await issueAccess(acct, family.app, iat), refreshToken,
        };
      },

      async attempt(a: any) {
        const key = limitKey(String(a?.accountId ?? ''), String(a?.address ?? ''));
        const slot = reserve(key);
        if (slot === 'down') return no('r6.store_down');
        if (slot === 'limit') return no('r6.limit');
        const acct = account(a.accountId);
        if (acct && erased.has(acct.id)) { refund(key); return no('r1.erased'); }
        if (!acct && erased.has(String(a.accountId))) { refund(key); return no('r1.erased'); }
        if (acct && (await verifyCredential(a.credential, acct))) {
          refund(key);
          return { ok: true, sub: acct.sub };
        }
        return no('r6.bad_credential');
      },
    },

    async refresh(a: any) {
      const h = await sha256(String(a?.refreshToken ?? ''));
      const family = families.get(refreshIndex.get(h) ?? '');
      if (!family) return no('r1.refresh_unknown');
      if (family.ended) return no('r1.session_ended');
      if (family.current !== h) { family.ended = true; return no('r1.refresh_reuse'); }
      const stamp = stampOf(family.sub);
      if (stamp !== undefined && family.issuedAt.get(h)! <= stamp) return no('r1.valid_after');
      const acct = account(family.sub);
      if (!acct) return no('r1.erased');
      const iat = issueTime(family.sub);
      const refreshToken = await newRefresh(family, iat);
      return { ok: true, sub: family.sub, sessionId: family.id, expiresIn: ACCESS_TTL, accessToken: await issueAccess(acct, family.app, iat), refreshToken };
    },

    async verify(token: string, over: Record<string, unknown> = {}) {
      const { jwk } = await keyReady;
      let sub: string | undefined;
      try { sub = JSON.parse(atob(String(token).split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))).sub; } catch { sub = undefined; }
      const ctx = {
        side: 'ow', app: 'ow', now: clock.now(), issuer,
        keySet: { [kid]: jwk },
        validAfter: typeof sub === 'string' ? readStamp(sub) : undefined,
        ...over,
      } as any;
      const r = await verifyToken(token, ctx);
      // A token that is both expired and older than the stamp answers as revoked, so an
      // erased id reads as erased long after the access lifetime. Signature is checked first.
      if (!r.ok && r.rule === 'tc.time' && typeof ctx.validAfter === 'number') {
        const iat = JSON.parse(atob(String(token).split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))).iat;
        if (typeof iat === 'number' && iat <= ctx.validAfter) {
          const again = await verifyToken(token, { ...ctx, now: iat });
          if (!again.ok && again.rule === 'tc.valid_after') return again;
        }
      }
      return r;
    },

    sessions: {
      async end(a: any) {
        const f = families.get(a?.sessionId);
        if (!f || (a.sub !== undefined && f.sub !== a.sub && account(a.sub)?.sub !== f.sub)) return no('r1.session_unknown');
        f.ended = true;
        return { ok: true };
      },
    },

    roles: {
      async change(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r1.unknown_account');
        acct.role = a.role;
        await stampEvent(acct.sub);
        return { ok: true };
      },
    },

    erasure: {
      async erase(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r1.unknown_account');
        await stampEvent(acct.sub);
        erased.add(acct.id);
        erased.add(acct.sub);
        accounts.delete(acct.id);
        bySub.delete(acct.sub);
        backupSets.delete(acct.sub);
        for (const [h, l] of links) if (l.sub === acct.sub) links.delete(h);
        return { ok: true };
      },
    },

    passkeys: {
      async markLost(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r1.unknown_account');
        await stampEvent(acct.sub);
        return { ok: true };
      },
    },

    /** The "tokens valid after" store. set() writes the store only, as another instance would. */
    validAfter: {
      async set(a: any) { stamps.set(a.sub, a.at); return { ok: true }; },
      async entry(sub: string) { return stamps.has(sub) ? { sub, validAfter: stamps.get(sub)! } : undefined; },
    },

    limits: { failedAttempts: FAILED_ATTEMPTS },

    recovery: {
      delaySeconds: OWNER_DELAY,

      async requestLink(a: any) {
        // The same work, the same wait and the same answer whether or not the address is known.
        const secret = b64url(rand(32));
        const h = await sha256(secret);
        const acct = [...accounts.values()].find((x) => x.addresses.includes(a?.address));
        await sleep(250);
        if (acct) {
          links.set(h, { sub: acct.sub, issuedAt: clock.now(), used: false });
          await mailer.send({ to: a.address, kind: 'recovery_link', secret });
        }
        return { ok: true, expiresInSeconds: LINK_TTL };
      },

      async useLink(a: any) {
        const row = links.get(await sha256(String(a?.token ?? '')));
        if (!row) return no('r5.link_unknown');
        if (row.used) return no('r5.link_used');
        if (clock.now() - row.issuedAt > LINK_TTL) return no('r5.link_expired');
        row.used = true;
        const acct = account(row.sub);
        if (!acct) return no('r5.link_unknown');
        if (acct.role === 'admin') return startOwner(acct);
        return { ok: true, status: 'recovered', sub: acct.sub };
      },

      async start(a: any) {
        const acct = [...accounts.values()].find((x) => x.addresses.includes(a?.address));
        if (!acct) { await sleep(250); return { ok: true, status: 'waiting' }; }
        return startOwner(acct);
      },

      async complete(a: any) {
        const acct = account(a?.sub);
        const since = acct ? pendingOwner.get(acct.sub) : undefined;
        if (!acct || since === undefined) return no('r5.no_recovery');
        if (clock.now() - since < OWNER_DELAY) return no('r5.delay');
        pendingOwner.delete(acct.sub);
        return service.recovery.completeOwner({ sub: acct.sub });
      },

      /** The effect of a finished owner recovery. Routes call complete(), which enforces the delay. */
      async completeOwner(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r1.unknown_account');
        await stampEvent(acct.sub);
        return { ok: true, sub: acct.sub };
      },
    },

    backupCodes: {
      async create(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r5.unknown_account');
        const gen = (backupGeneration.get(acct.sub) ?? 0) + 1;
        backupGeneration.set(acct.sub, gen);
        const set: string[] = [];
        const rows = backupSets.get(acct.sub) ?? [];
        for (let i = 0; i < BACKUP_CODES_PER_SET; i++) {
          const code = b64url(rand(16));
          const salt = randHex(16);
          set.push(code);
          rows.push({ gen, salt, hash: await sha256(salt + code), used: false });
        }
        backupSets.set(acct.sub, rows);
        return { ok: true, codes: set };
      },

      async use(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r6.bad_credential');
        const key = limitKey(acct.id, 'none');
        const slot = reserve(key);
        if (slot === 'down') return no('r6.store_down');
        if (slot === 'limit') return no('r6.limit');
        const current = backupGeneration.get(acct.sub) ?? 0;
        let found: any;
        for (const r of backupSets.get(acct.sub) ?? []) {
          if (same(await sha256(r.salt + String(a.code ?? '')), r.hash)) found = r;
        }
        if (!found) return no('r6.bad_credential');
        if (found.gen !== current) { refund(key); return no('r5.code_revoked'); }
        if (found.used) { refund(key); return no('r5.code_used'); }
        found.used = true;
        refund(key);
        if (acct.role === 'admin') return startOwner(acct);
        return { ok: true, status: 'signed_in', sub: acct.sub };
      },

      async describe() {
        return { bitsPerCode: 128, hash: { salted: true, algorithm: 'sha-256' } };
      },
    },

    debug: {
      async dumpStore() {
        return {
          accounts: [...accounts.values()], codes: [...codes.entries()], links: [...links.entries()],
          backupSets: [...backupSets.entries()], families: [...families.values()].map((f) => ({ ...f, issuedAt: [...f.issuedAt] })),
          refresh: [...refreshIndex.entries()], stamps: [...stamps.entries()],
        };
      },
    },
  };

  async function startOwner(acct: any) {
    if (!pendingOwner.has(acct.sub)) pendingOwner.set(acct.sub, clock.now());
    for (const to of acct.addresses) await mailer.send({ to, kind: 'recovery_notice' });
    for (const target of acct.passkeys) await notifier.notify({ kind: 'passkey', target });
    return { ok: true, status: 'waiting' };
  }

  return service;
}
