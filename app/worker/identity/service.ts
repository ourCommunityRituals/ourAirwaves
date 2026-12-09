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
import { b64url, randHex, rand, sha256, sha256b64, same } from './util';

const ACCESS_TTL = 600;
const CODE_TTL = 60;
const LINK_TTL = 900;
const OWNER_DELAY = 24 * 60 * 60;
const FAILED_ATTEMPTS = 5;
const STAMP_CACHE_SECONDS = 60;
const BACKUP_CODES_PER_SET = 10;
const ACCOUNT_FAIL_CAP = 20;
const FAIL_WAIT_BASE = 60;
const FAIL_WAIT_MAX = 3600;
const FAIL_FORGET = 3600;
/** Refresh family lifetimes (same numbers as the cookie): members 30 min idle / 12 h; admin and owner 15 min / 8 h. */
const FAMILY_LIMITS = { member: { idle: 30 * 60, absolute: 12 * 60 * 60 }, boss: { idle: 15 * 60, absolute: 8 * 60 * 60 } };
const BOSS_ROLES = new Set(['admin', 'owner']);
const REQ_WINDOW = 900;
const REQ_PER_ADDRESS = 3;
const REQ_PER_SOURCE = 10;
const CHALLENGE_TTL = 300;

const enc = new TextEncoder();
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

const RECOVERY_CHANNELS: string[] = ['email'];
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
  const enrolLinks = new Map<string, { sub: string; issuedAt: number; used: boolean }>();
  const backupSets = new Map<string, any[]>();
  const backupGeneration = new Map<string, number>();
  const pendingOwner = new Map<string, { since: number; secretHash: string; cancelHash: string }>();
  const proofs = new Map<string, { accountId: string; at: number }>();
  const acctFails = new Map<string, { fails: number; lockedUntil: number; last: number }>();
  const reqLog = new Map<string, number[]>();
  const challenges = new Map<string, { sub: string; at: number }>();
  const RP_ID: string = deps.rpId ?? 'ow.test';
  const RP_ORIGIN: string = deps.rpOrigin ?? 'https://identity.ow.test';
  const newSub: () => string = deps.newSub ?? (() => randHex(16));
  const eraseHooks: ((sub: string) => void)[] = [];
  /** A new account's opaque id: never its own id, never an id or sub already held. */
  function freshSub(id: string): string | undefined {
    for (let i = 0; i < 5; i++) {
      const sub = newSub();
      if (sub !== id && !accounts.has(sub) && !bySub.has(sub)) return sub;
    }
    return undefined;
  }
  const BRAND_HOSTS: Record<string, string> = deps.brandHosts ?? { 'brand-a.ow.test': 'brand-a', 'brand-b.ow.test': 'brand-b', 'brand-c.ow.test': 'brand-c' };
  const counts = new Map<string, number>();
  const auditRows: { sub: string; role: string; at: number; event: string }[] = [];
  const diagnostics: { event: string; at: number }[] = [];
  const passkeyRows: { sub: string; credentialId: string; at: number }[] = [];
  const diag = (event: string) => void diagnostics.push({ event, at: clock.now() });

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

  async function issueAccess(acct: any, app: string, iat: number, member?: { brand: string; role: string }) {
    const b = member ?? (acct.brand ? { brand: acct.brand, role: acct.role } : undefined);
    const claims: Record<string, unknown> = {
      iss: issuer, aud: app, sub: acct.sub,
      ...(b ? { brand: b.brand, role: b.role } : {}),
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

  // ---- per-account failure cap across buckets, with a growing wait (threat pass item 10) ----
  const accountLocked = (id: string) => (acctFails.get(id)?.lockedUntil ?? 0) > clock.now();
  function recordFailure(id: string) {
    const now = clock.now();
    let f = acctFails.get(id);
    if (!f || now - f.last > FAIL_FORGET) f = { fails: 0, lockedUntil: 0, last: now };
    f.fails++;
    f.last = now;
    if (f.fails >= ACCOUNT_FAIL_CAP) f.lockedUntil = now + Math.min(FAIL_WAIT_MAX, FAIL_WAIT_BASE * 2 ** (f.fails - ACCOUNT_FAIL_CAP));
    acctFails.set(id, f);
  }

  // ---- refresh family lifetimes (item 7) ----
  const limitsFor = (family: any) => {
    const role = family.member?.role ?? account(family.sub)?.role;
    return BOSS_ROLES.has(String(role)) ? FAMILY_LIMITS.boss : FAMILY_LIMITS.member;
  };
  const familyOver = (family: any) => {
    const l = limitsFor(family);
    const now = clock.now();
    return now - family.createdAt >= l.absolute ? 'r1.family_expired' : now - family.lastUsed >= l.idle ? 'r1.family_idle' : undefined;
  };
  function dropFamily(family: any) {
    families.delete(family.id);
    for (const h of family.issuedAt.keys()) refreshIndex.delete(h);
  }
  function pruneFamilies(exceptId?: string) {
    for (const f of [...families.values()]) if (f.id !== exceptId && familyOver(f)) dropFamily(f);
  }

  // ---- the one-use proof from a successful attempt (item 1) ----
  async function takeProof(accountId: string, given: unknown) {
    const ph = await sha256(String(given ?? ''));
    const proof = proofs.get(ph);
    if (!proof || proof.accountId !== accountId || clock.now() - proof.at >= CODE_TTL) return false;
    proofs.delete(ph);
    return true;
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
      async createMulti(a: any) {
        // An id is looked up as an id only here: an id equal to someone's sub is refused, never resolved to that account.
        if (bySub.has(String(a?.id))) return no('r1.id_taken');
        const existing = accounts.get(String(a?.id));
        if (existing) return { ok: true, sub: existing.sub };
        for (const role of a.platformRoles ?? []) if (holdsElsewhere(a.personId, role, undefined)) return no('r12.one_account_per_person');
        const sub = freshSub(String(a.id));
        if (sub === undefined) return no('r1.id_taken');
        accounts.set(a.id, { id: a.id, sub, designations: [], addresses: [...(a.addresses ?? [])], passkeys: [], personId: a.personId, platformRoles: [...(a.platformRoles ?? [])], memberships: (a.memberships ?? []).map((m: any) => ({ brand: m.brand, role: m.role })) });
        bySub.set(sub, a.id);
        return { ok: true, sub };
      },

      async create(a: any) {
        if (bySub.has(String(a?.id))) return no('r1.id_taken');
        const existing = accounts.get(String(a?.id));
        if (existing) return { ok: true, sub: existing.sub };
        const sub = freshSub(String(a.id));
        if (sub === undefined) return no('r1.id_taken');
        const row = {
          id: a.id, sub, brand: a.brand, role: a.role, designations: a.designations ?? [],
          addresses: [...(a.addresses ?? [])], passkeys: [...(a.passkeys ?? [])],
        };
        accounts.set(a.id, row);
        bySub.set(sub, a.id);
        return { ok: true, sub };
      },
    },

    brand: {
      /** The by-id route patterns an app must scope by brand (placeholder list until the apps publish theirs). */
      async byIdRoutes() { return ['/admin/events/:id', '/admin/sponsors/:id', '/admin/poster-deployments/:id']; },

      async signIn(a: any) {
        const acct = account(a?.accountId);
        const m = acct?.memberships?.find((x: any) => x.brand === a.brand);
        if (!acct || !m) return no('r10.not_member');
        // Like start: only on the back of a successful attempt.
        if (!(await takeProof(acct.id, a.proof))) return no('r3.no_proof');
        pruneFamilies();
        const iat = issueTime(acct.sub);
        const family = { id: randHex(16), sub: acct.sub, app: 'ow', ended: false, createdAt: clock.now(), lastUsed: clock.now(), issuedAt: new Map<string, number>(), member: { brand: m.brand, role: m.role } };
        families.set(family.id, family);
        const refreshToken = await newRefresh(family, iat);
        auditRows.push({ sub: acct.sub, role: m.role, at: clock.now(), event: 'sign_in' });
        diag('sign_in');
        return { ok: true, sub: acct.sub, sessionId: family.id, accessToken: await issueAccess(acct, family.app, iat, family.member), refreshToken };
      },

      membership: {
        /** Change the role in one membership. Stamps the account: older tokens and sessions stop. */
        async change(a: any) {
          const acct = account(a?.sub);
          const m = acct?.memberships?.find((x: any) => x.brand === a.brand);
          if (!acct || !m) return no('r10.not_member');
          m.role = a.role;
          await stampEvent(acct.sub);
          return { ok: true };
        },
        async remove(a: any) {
          const acct = account(a?.sub);
          const i = acct?.memberships?.findIndex((x: any) => x.brand === a.brand) ?? -1;
          if (!acct || i < 0) return no('r10.not_member');
          acct.memberships.splice(i, 1);
          await stampEvent(acct.sub);
          return { ok: true };
        },
      },

      async switch(a: any) {
        const family = families.get(String(a?.sessionId));
        if (!family || family.ended) return no('r1.session_ended');
        const acct = account(family.sub);
        const m = acct?.memberships?.find((x: any) => x.brand === a.brand);
        if (!acct || !m) return no('r10.not_member');
        family.member = { brand: m.brand, role: m.role };
        diag('brand_switch');
        return { ok: true, accessToken: await issueAccess(acct, family.app, issueTime(acct.sub), family.member) };
      },

      /** One request's brand check: by-id routes compare the token brand with the request brand; hosts name their brand. */
      async checkRequest(a: any) {
        const over: Record<string, unknown> = {};
        if (a?.requestBrand !== undefined) over.requestBrand = a.requestBrand;
        if (a?.host !== undefined) {
          // The brand comes from the reviewed host table, never from the host's first label.
          const brand = Object.prototype.hasOwnProperty.call(BRAND_HOSTS, String(a.host).toLowerCase()) ? BRAND_HOSTS[String(a.host).toLowerCase()] : undefined;
          if (brand === undefined) return no('r10.host');
          over.requestBrand = brand;
        }
        const r = await service.verify(a.token, over);
        if (!r.ok && a?.host !== undefined && r.rule === 'tc.brand') return no('r10.host');
        return r;
      },
    },

    passkeys: {
      async markLost(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r1.unknown_account');
        await stampEvent(acct.sub);
        return { ok: true };
      },

      /** Registration options: user verification required, no attestation asked for (R11). */
      async options(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r11.unknown_account');
        const challenge = b64url(rand(32));
        challenges.set(await sha256(challenge), { sub: acct.sub, at: clock.now() });
        return { ok: true, challenge, rpId: RP_ID, origin: RP_ORIGIN, userVerification: 'required', attestation: 'none' };
      },

      async register(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r11.unknown_account');
        if (a.userVerified !== true) return no('r11.user_verification');
        if (a.attestation !== undefined && a.attestation !== 'none') return no('r11.attestation');
        // The await comes first; the challenge check and its spend are one synchronous block.
        const ch = await sha256(String(a.challenge ?? ''));
        const row = challenges.get(ch);
        if (!row || row.sub !== acct.sub || clock.now() - row.at >= CHALLENGE_TTL) return no('r11.challenge');
        challenges.delete(ch);
        if (a.origin !== RP_ORIGIN) return no('r11.origin');
        if (a.rpId !== RP_ID) return no('r11.rp_id');
        const credentialId = String(a.credentialId);
        if ([...accounts.values()].some((x: any) => x.passkeys.includes(credentialId)) || passkeyRows.some((r) => same(String(r.credentialId), String(credentialId)))) return no('r11.credential_taken');
        acct.passkeys.push(String(a.credentialId));
        passkeyRows.push({ sub: acct.sub, credentialId: String(a.credentialId), at: clock.now() });
        return { ok: true, sub: acct.sub };
      },

      async status(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r11.unknown_account');
        const count = passkeyRows.filter((r) => r.sub === acct.sub).length;
        return { ok: true, count, encourageSecond: count < 2, blocksSignIn: false };
      },
    },

    audit: {
      /** One audit row from a service surface: opaque id and role only, never free text. */
      async record(a: any) { auditRows.push({ sub: a.sub, role: a.role, at: clock.now(), event: a.event }); return { ok: true }; },
      async rows() { return auditRows.map((r) => ({ ...r })); },
      async update() { return no('r9.append_only'); },
      async delete() { return no('r9.append_only'); },
    },

    logs: {
      /** The diagnostic log: events and times only, never a token, session id or opaque id (R9). */
      async diagnostic() { return diagnostics.map((d) => ({ ...d })); },
    },

    signIn: {
      async start(a: any) {
        if (a?.responseType !== 'code') return no('r3.code_flow_only');
        // The client never chooses the brand: the service picks it from the account (R10).
        if (a?.brand !== undefined) return no('r10.client_brand');
        const client = clients[a?.clientId];
        if (!client || a.redirectUri !== client.redirect) return no('r3.redirect_exact');
        if (!present(a.state)) return no('r3.state');
        if (!present(a.nonce)) return no('r3.nonce');
        if (!present(a.codeChallenge) || a.codeChallengeMethod !== 'S256') return no('r3.pkce');
        const acct = account(a.accountId);
        if (!acct || erased.has(acct.id)) return no('r3.account');
        // A code is issued only on the back of a successful attempt: the one-use proof it returned.
        if (!(await takeProof(acct.id, a.proof))) return no('r3.no_proof');
        const code = b64url(rand(32));
        codes.set(await sha256(code), {
          clientId: a.clientId, redirectUri: a.redirectUri, challenge: a.codeChallenge,
          state: a.state, nonce: a.nonce, accountId: acct.id, issuedAt: clock.now(), used: false,
        });
        diag('sign_in_start');
        return { ok: true, code };
      },

      async exchange(a: any) {
        // Every await comes first; the checks and the spend are one synchronous block, so two parallel calls cannot both win.
        const codeHash = await sha256(String(a?.code ?? ''));
        const verifierHash = present(a?.codeVerifier) ? await sha256b64(a.codeVerifier) : undefined;
        const row = codes.get(codeHash);
        if (!row) return no('r3.code_unknown');
        if (row.used) return no('r3.code_used');
        if (clock.now() - row.issuedAt >= CODE_TTL) return no('r3.code_expired');
        if (a.clientId !== row.clientId || a.redirectUri !== row.redirectUri) return no('r3.code_binding');
        if (a.state !== row.state) return no('r3.state');
        if (verifierHash === undefined || !same(verifierHash, row.challenge)) return no('r3.pkce');
        row.used = true;
        const acct = account(row.accountId);
        if (!acct) { diag('erased'); return no('r3.code_unknown'); }
        const iat = issueTime(acct.sub);
        pruneFamilies();
        const family = { id: randHex(16), sub: acct.sub, app: clients[row.clientId].app, ended: false, createdAt: clock.now(), lastUsed: clock.now(), issuedAt: new Map<string, number>(), member: row.member as { brand: string; role: string } | undefined };
        families.set(family.id, family);
        const refreshToken = await newRefresh(family, iat);
        auditRows.push({ sub: acct.sub, role: family.member?.role ?? acct.role ?? 'none', at: clock.now(), event: 'sign_in' });
        diag('sign_in');
        return {
          ok: true, sub: acct.sub, sessionId: family.id, nonce: row.nonce, expiresIn: ACCESS_TTL,
          accessToken: await issueAccess(acct, family.app, iat, family.member), refreshToken,
        };
      },

      async attempt(a: any) {
        const key = limitKey(String(a?.accountId ?? ''), String(a?.address ?? ''));
        const slot = reserve(key);
        if (slot === 'down') return no('r6.store_down');
        if (slot === 'limit') return no('r6.limit');
        const acct = account(a.accountId);
        // An erased account answers exactly like an unknown one; only the diagnostic log keeps the word.
        if (erased.has(String(a.accountId)) || (acct && erased.has(acct.id))) { diag('erased'); return no('r6.bad_credential'); }
        // Failures count per account across every address bucket; past the cap the account waits, longer each time.
        if (acct && accountLocked(acct.id)) { refund(key); return no('r6.limit'); }
        if (acct && (await verifyCredential(a.credential, acct))) {
          refund(key);
          const proof = b64url(rand(32));
          proofs.set(await sha256(proof), { accountId: acct.id, at: clock.now() });
          return { ok: true, sub: acct.sub, proof };
        }
        if (acct) recordFailure(acct.id);
        return no('r6.bad_credential');
      },
    },

    async refresh(a: any) {
      // Awaits first (the presented hash and the next token's hash); the checks and the rotation are one synchronous block.
      const h = await sha256(String(a?.refreshToken ?? ''));
      const next = b64url(rand(32));
      const nextHash = await sha256(next);
      const family = families.get(refreshIndex.get(h) ?? '');
      if (!family) return no('r1.refresh_unknown');
      if (family.ended) return no('r1.session_ended');
      if (family.current !== h) { family.ended = true; return no('r1.refresh_reuse'); }
      const over = familyOver(family);
      if (over) { dropFamily(family); return no(over); }
      const stamp = stampOf(family.sub);
      if (stamp !== undefined && family.issuedAt.get(h)! <= stamp) return no('r1.valid_after');
      const acct = account(family.sub);
      if (!acct) { diag('erased'); return no('r1.refresh_unknown'); }
      // The membership as it is now, not the one cached when the family began.
      if (family.member) {
        const m = acct.memberships?.find((x: any) => x.brand === family.member.brand);
        if (!m) { family.ended = true; return no('r10.not_member'); }
        family.member = { brand: m.brand, role: m.role };
      }
      diag('refresh');
      const iat = issueTime(family.sub);
      family.lastUsed = clock.now();
      pruneFamilies(family.id);
      family.current = nextHash;
      family.issuedAt.set(nextHash, iat);
      refreshIndex.set(nextHash, family.id);
      return { ok: true, sub: family.sub, sessionId: family.id, expiresIn: ACCESS_TTL, accessToken: await issueAccess(acct, family.app, iat, family.member), refreshToken: next };
    },

    async verify(token: string, over: Record<string, unknown> = {}) {
      const { jwk } = await keyReady;
      let sub: string | undefined;
      try { sub = JSON.parse(atob(String(token).split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))).sub; } catch { sub = undefined; }
      const ctx = {
        side: 'ow', app: 'ow', now: clock.now(), issuer,
        keySet: { [kid]: jwk },
        validAfter: typeof sub === 'string' ? readStamp(sub) : undefined,
        // The caller may name the request's brand and nothing else: not the keys, clock, stamp or issuer.
        ...(over.requestBrand !== undefined ? { requestBrand: over.requestBrand } : {}),
      } as any;
      return verifyToken(token, ctx);
    },

    sessions: {
      /** Whether a session is still live in the service: not ended, not reused, not erased. */
      async alive(a: any) {
        const f = families.get(a?.sessionId);
        if (!f || f.ended || !account(f.sub)) return { ok: true, alive: false };
        // The R1 stamp (erasure, role change, lost passkey) ends every session issued before it.
        const stamp = stampOf(f.sub);
        const latest = Math.max(...f.issuedAt.values());
        if (stamp !== undefined && latest <= stamp) return { ok: true, alive: false };
        return { ok: true, alive: true, sub: f.sub, role: f.member?.role ?? account(f.sub)?.role, platformRoles: [...(account(f.sub)?.platformRoles ?? [])], personId: account(f.sub)?.personId, addresses: [...(account(f.sub)?.addresses ?? [])] };
      },

      async end(a: any) {
        const f = families.get(a?.sessionId);
        if (!f || (a.sub !== undefined && f.sub !== a.sub && account(a.sub)?.sub !== f.sub)) return no('r1.session_unknown');
        f.ended = true;
        diag('sign_out');
        return { ok: true };
      },
    },

    roles: {
      /** A platform role goes to one account per person, so "two different people" can be checked by account. */
      async grantPlatform(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r1.unknown_account');
        if (holdsElsewhere(acct.personId, String(a.role), acct.sub)) return no('r12.one_account_per_person');
        if (!acct.platformRoles.includes(a.role)) acct.platformRoles.push(String(a.role));
        await stampEvent(acct.sub);
        return { ok: true };
      },

      async change(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r1.unknown_account');
        acct.role = a.role;
        await stampEvent(acct.sub);
        return { ok: true };
      },
    },

    /** Single-use enrolment links (R5 shape: hashed at rest, 900 s, one answer for every failure). */
    enrolment: {
      async issue(a: any) {
        // As in owner recovery: every contact already on the profile is told, the new address gets the link.
        const acct = account(a.sub);
        if (a.notify !== false) {
          for (const to of acct?.addresses ?? []) await mailer.send({ to, kind: 'claim_notice' });
          for (const target of acct?.passkeys ?? []) await notifier.notify({ kind: 'passkey', target });
        }
        const secret = b64url(rand(32));
        enrolLinks.set(await sha256(secret), { sub: String(a.sub), issuedAt: clock.now(), used: false });
        await mailer.send({ to: a.address, kind: 'enrolment_link', secret });
        return { ok: true };
      },
      /** peek checks the link without spending it. */
      async consume(a: any) {
        const row = enrolLinks.get(await sha256(String(a?.secret ?? '')));
        if (!row || row.used || clock.now() - row.issuedAt >= LINK_TTL) return no('r12.enrol_link');
        if (!a.peek) row.used = true;
        return { ok: true, sub: row.sub };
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
        for (const [h, l] of enrolLinks) if (l.sub === acct.sub) enrolLinks.delete(h);
        for (let i = passkeyRows.length - 1; i >= 0; i--) if (passkeyRows[i]!.sub === acct.sub) passkeyRows.splice(i, 1);
        for (const f of [...families.values()]) if (f.sub === acct.sub) dropFamily(f);
        for (const [h, c] of challenges) if (c.sub === acct.sub) challenges.delete(h);
        for (const [h, p] of proofs) if (p.accountId === acct.id) proofs.delete(h);
        pendingOwner.delete(acct.sub);
        acctFails.delete(acct.id);
        for (const hook of eraseHooks) hook(acct.sub);
        return { ok: true };
      },
    },

    /** The "tokens valid after" store. set() writes the store only, as another instance would. */
    validAfter: {
      async set(a: any) { setStamp(a.sub, a.at); return { ok: true }; },
      async entry(sub: string) { return stamps.has(sub) ? { sub, validAfter: stamps.get(sub)! } : undefined; },
    },

    limits: { failedAttempts: FAILED_ATTEMPTS },

    /** Surfaces built over the service register here to clear their own rows when an account is erased. */
    onErase(fn: (sub: string) => void) { eraseHooks.push(fn); },

    recovery: {
      delaySeconds: OWNER_DELAY,

      /** The channels a recovery link can go by: the one list requestLink checks against. */
      async channels() { return [...RECOVERY_CHANNELS]; },

      async requestLink(a: any) {
        // Email is the only recovery channel (R11): no SMS path.
        if (a?.channel !== undefined && !RECOVERY_CHANNELS.includes(a.channel)) return no(a.channel === 'sms' ? 'r11.no_sms' : 'r11.channel');
        const address = String(a?.address ?? '').trim().toLowerCase();
        // The same work, the same wait and the same answer whether or not the address is known or the limit is spent.
        const secret = b64url(rand(32));
        const h = await sha256(secret);
        const acct = [...accounts.values()].find((x) => x.addresses.some((y: string) => y.toLowerCase() === address));
        const allowed = takeRequestSlot(`addr:${address}`, REQ_PER_ADDRESS) && takeRequestSlot(`src:${addressBucket(String(a?.source ?? 'none'))}`, REQ_PER_SOURCE);
        await sleep(250);
        if (acct && allowed) {
          links.set(h, { sub: acct.sub, issuedAt: clock.now(), used: false, address });
          // Sent after the answer: the caller does not wait for the mail, known address or not.
          void (async () => { try { await mailer.send({ to: address, kind: 'recovery_link', secret }); } catch { /* a failed send is the mailer's to report */ } })();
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
        // A plain recovery opens a re-enrolment, never a session: the enrolment link goes to the address that asked.
        await service.enrolment.issue({ sub: acct.sub, address: row.address, notify: false });
        return { ok: true, status: 'enrolment_link_sent' };
      },

      async start(a: any) {
        const acct = [...accounts.values()].find((x) => x.addresses.includes(a?.address));
        if (!acct) { await sleep(250); return { ok: true, status: 'waiting', secret: b64url(rand(32)) }; }
        return startOwner(acct);
      },

      /** Completes only for the caller who started: the secret from start, hashed here, must match. */
      async complete(a: any) {
        const acct = account(a?.sub);
        const p = acct ? pendingOwner.get(acct.sub) : undefined;
        if (!acct || p === undefined) return no('r5.no_recovery');
        if (!same(await sha256(String(a?.secret ?? '')), p.secretHash)) return no('r5.secret');
        if (pendingOwner.get(acct.sub) !== p) return no('r5.no_recovery');
        if (clock.now() - p.since < OWNER_DELAY) return no('r5.delay');
        pendingOwner.delete(acct.sub);
        return service.recovery.completeOwner({ sub: acct.sub });
      },

      /** Ends the wait. Allowed with the cancel secret from a notice, or a valid passkey that is on the account. */
      async cancel(a: any) {
        const acct = account(a?.sub);
        const p = acct ? pendingOwner.get(acct.sub) : undefined;
        if (!acct || !p) return no('r5.cancel_refused');
        let allowed = false;
        if (a.secret !== undefined) allowed = same(await sha256(String(a.secret)), p.cancelHash);
        else if (a.credential !== undefined) allowed = acct.passkeys.includes(String(a.credential?.credentialId)) && !!(await verifyCredential(a.credential, acct));
        if (!allowed || pendingOwner.get(acct.sub) !== p) return no('r5.cancel_refused');
        pendingOwner.delete(acct.sub);
        diag('recovery_cancel');
        return { ok: true };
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
        if (accountLocked(acct.id)) { refund(key); return no('r6.limit'); }
        const current = backupGeneration.get(acct.sub) ?? 0;
        let found: any;
        for (const r of backupSets.get(acct.sub) ?? []) {
          if (same(await sha256(r.salt + String(a.code ?? '')), r.hash)) found = r;
        }
        if (!found) { recordFailure(acct.id); return no('r6.bad_credential'); }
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
      /** Test-only: change a membership without a stamp, as another instance's write would. */
      async setMembership(a: any) {
        const acct = account(a?.sub);
        if (!acct) return no('r1.unknown_account');
        acct.memberships = (acct.memberships ?? []).filter((x: any) => x.brand !== a.brand);
        if (a.role !== undefined) acct.memberships.push({ brand: a.brand, role: a.role });
        return { ok: true };
      },

      async dumpStore() {
        return {
          accounts: [...accounts.values()], codes: [...codes.entries()], links: [...links.entries()], enrolLinks: [...enrolLinks.entries()],
          backupSets: [...backupSets.entries()], families: [...families.values()].map((f) => ({ ...f, issuedAt: [...f.issuedAt] })),
          refresh: [...refreshIndex.entries()], stamps: [...stamps.entries()], passkeys: passkeyRows.map((r) => ({ ...r })),
        };
      },
    },
  };

  /** Whether another account of the same person already holds a platform role. */
  function holdsElsewhere(personId: unknown, role: string, exceptSub: string | undefined) {
    if (personId === undefined) return false;
    return [...accounts.values()].some((x: any) => x.personId === personId && x.sub !== exceptSub && (x.platformRoles ?? []).includes(role));
  }

  /** One slot in a request window, per key. Past the cap the caller is not told. */
  function takeRequestSlot(key: string, cap: number) {
    const now = clock.now();
    const log = (reqLog.get(key) ?? []).filter((t) => now - t < REQ_WINDOW);
    if (reqLog.size > 5000) for (const [k, v] of reqLog) if (v.every((t) => now - t >= REQ_WINDOW)) reqLog.delete(k);
    if (log.length >= cap) { reqLog.set(key, log); return false; }
    log.push(now);
    reqLog.set(key, log);
    return true;
  }

  async function startOwner(acct: any) {
    // The requester's secret is stored only if no recovery is pending: a second start cannot take the first one over.
    const secret = b64url(rand(32));
    const cancel = b64url(rand(32));
    const secretHash = await sha256(secret);
    const cancelHash = await sha256(cancel);
    const fresh = !pendingOwner.has(acct.sub);
    if (fresh) pendingOwner.set(acct.sub, { since: clock.now(), secretHash, cancelHash });
    for (const to of acct.addresses) await mailer.send({ to, kind: 'recovery_notice', secret: fresh ? cancel : undefined });
    for (const target of acct.passkeys) await notifier.notify({ kind: 'passkey', target });
    return { ok: true, status: 'waiting', secret };
  }

  return service;
}
