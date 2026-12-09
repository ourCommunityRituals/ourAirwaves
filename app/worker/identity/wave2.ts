/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The wave 2 surfaces of the OW sign-in service (ADR-018 Decision 12: R4, R9 to
 * R14), put together over the one service. Like the service, nothing here is
 * wired to a route yet.
 */
import { createServiceCredentials } from './service-credentials';
import { randHex } from './util';

const no = (rule: string) => ({ ok: false as const, rule });
const SESSION_COOKIE = '__Host-ow_session';
const SAME_SITE = 'Strict' as const;
const SAME_SITE_REASONS: Record<string, string> = {
  Strict: 'Strict: the sign-in callback redirects to a fixed path and no session is set on the cross-site hop, so the cookie never needs to ride a cross-site redirect.',
  Lax: 'Lax: the cookie must ride the top-level sign-in return redirect from another site.',
};
const buildSessionCookie = (value: string) => `${SESSION_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=${SAME_SITE}`;
/** Cookie lifetimes (Jon, 9 Dec): idle 30 minutes and absolute 12 hours; brand admin and owner sessions idle 15 minutes and absolute 8 hours. Never read from a request. */
const LIMITS = { member: { idle: 30 * 60, absolute: 12 * 60 * 60 }, boss: { idle: 15 * 60, absolute: 8 * 60 * 60 } };
const BOSS_ROLES = new Set(['admin', 'owner']);
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The sign-in page: plain HTML, no script, no storage, nothing from another origin. */
const SIGN_IN_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in</title></head>
<body><main><h1>Sign in</h1><form method="post" action="/sign-in"><label>Email <input type="email" name="address" autocomplete="username webauthn" required></label><button type="submit">Continue</button></form></main></body></html>`;

const cookieNames = (cookie: string | undefined) =>
  String(cookie ?? '').split(';').map((p) => p.trim().split('=')[0] ?? '').filter((n) => n !== '');

export function createWave2(svc: any, deps: any): any {
  const adminOrigin: string = deps.adminOrigin ?? 'https://identity.ow.test';
  const credentials = createServiceCredentials({ clock: deps.clock });

  // ---- R4: the session cookie holds an opaque id that maps to the session, never the token ----
  const cookies = new Map<string, { sessionId: string; createdAt: number; lastSeen: number }>();

  const web = {
    async sessionCookie(a: any) {
      const value = randHex(16);
      const at = deps.clock.now();
      cookies.set(value, { sessionId: String(a?.sessionId), createdAt: at, lastSeen: at });
      return { ok: true, header: buildSessionCookie(value) };
    },

    /** A cookie to its session: refused when unknown, idle, past its absolute life, or when the service has ended the session. */
    async resolve(a: any) {
      const v = String(a?.cookie ?? '');
      const c = cookies.get(v);
      if (!c) return no('r4.unknown_cookie');
      const now = deps.clock.now();
      const live = await svc.sessions.alive({ sessionId: c.sessionId });
      if (!live.alive) { cookies.delete(v); return no('r4.session_ended'); }
      const limit = BOSS_ROLES.has(String(live.role)) ? LIMITS.boss : LIMITS.member;
      if (now - c.createdAt >= limit.absolute) { cookies.delete(v); return no('r4.absolute'); }
      if (now - c.lastSeen >= limit.idle) { cookies.delete(v); return no('r4.idle'); }
      c.lastSeen = now;
      return { ok: true, sessionId: c.sessionId };
    },

    /** Sign out: ends the session in the service, forgets the cookie, and sends the header that clears it. */
    async signOut(a: any) {
      const v = String(a?.cookie ?? '');
      const c = cookies.get(v);
      if (!c) return no('r4.unknown_cookie');
      await svc.sessions.end({ sessionId: c.sessionId });
      cookies.delete(v);
      return { ok: true, header: `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=${SAME_SITE}; Max-Age=0` };
    },

    async describe() {
      // Read off a header the real builder makes, never typed in.
      const made = buildSessionCookie('probe').split(';').map((x) => x.trim());
      const sameSite = made.find((x) => /^SameSite=/i.test(x))?.split('=')[1] ?? '';
      return { ok: true, sameSite, sameSiteReason: SAME_SITE_REASONS[sameSite] ?? '' };
    },

    /** Where the sign-in callback sends the browser: a fixed path, never a token or session id. */
    async callbackRedirect(a: any) {
      if (!cookies || !a?.sessionId) return no('r4.no_session');
      return { ok: true, location: '/signed-in' };
    },

    async signInPageHtml() {
      return { ok: true, html: SIGN_IN_HTML };
    },

    /** An admin-host request: only the session cookie is read, and every write passes the same-origin and JSON-only guard. */
    async adminRequest(a: any) {
      const method = String(a?.method ?? 'GET').toUpperCase();
      const h: Record<string, string> = Object.fromEntries(Object.entries(a?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      if (!READ_METHODS.has(method)) {
        const site = h['sec-fetch-site'];
        const origin = h['origin'];
        const sameOrigin = site === 'same-origin' || (site === undefined && origin === adminOrigin);
        if (!sameOrigin) return no('r4.same_origin');
        if (!/^application\/json(\s*;|$)/i.test(h['content-type'] ?? '')) return no('r4.json_only');
      }
      const names = cookieNames(a?.cookie ?? h['cookie']).filter((n) => n === SESSION_COOKIE);
      return { ok: true, seen: { cookieNames: names } };
    },
  };

  // ---- R14: the identity origin's sign-in page ----
  const STAFF_PATHS = new Set(['/staff', '/staff/login', '/super-admin', '/admin/staff']);
  const page = {
    async handle(a: any) {
      const url = new URL(String(a?.url));
      if (url.origin !== adminOrigin) return no('r14.wrong_origin');
      if (STAFF_PATHS.has(url.pathname)) return no('r14.no_staff_login');
      if (url.pathname !== '/sign-in') return no('r14.not_found');
      // The page needs no cookie, so it reads none: ose_anon is never looked at.
      return { ok: true, cookiesRead: [] as string[], setCookie: '', html: SIGN_IN_HTML };
    },
    async describe() {
      return { ok: true, usesOhttp: false };
    },
  };

  // ---- R12: existing name-only profiles ----
  const profiles = new Map<string, any>();
  const legacySessions = new Map<string, string>();
  const reports: { profileId: string; note: string }[] = [];
  const pending = new Map<string, { profileId: string; address: string; starterSub: string; starterPerson: unknown; starterAddresses: string[]; at: number }>();
  // An erased profile's pending claims go with it.
  svc.onErase((sub: string) => { for (const [k, c] of pending) if (profiles.get(c.profileId)?.sub === sub) pending.delete(k); });
  const CLAIM_SECONDS = 24 * 60 * 60;
  const MAX_PENDING = 20;
  const heldBy = (addresses: string[], address: string) => addresses.some((x) => x.toLowerCase() === address.trim().toLowerCase());

  /** A live session whose account holds the platform profile-recovery role. */
  const recoverer = async (sessionId: unknown): Promise<any> => {
    const live = sessionId ? await svc.sessions.alive({ sessionId: String(sessionId) }) : undefined;
    if (!live?.alive) return no('r12.no_session');
    if (!live.platformRoles.includes('profile_recovery')) return no('r12.recovery_role');
    return { ok: true, sub: live.sub, person: live.personId, addresses: live.addresses as string[] };
  };

  const legacy = {
    async seed(a: any) {
      const made = await svc.accounts.create({ id: a.profileId, addresses: [...(a.contacts ?? [])], passkeys: [] });
      profiles.set(a.profileId, { profileId: a.profileId, name: a.name, sub: made.sub, claimed: false, erased: false });
      return { ok: true, sub: made.sub };
    },

    async openSession(a: any) {
      if (!profiles.has(a?.profileId)) return no('r12.unknown_profile');
      const sessionId = randHex(16);
      legacySessions.set(sessionId, a.profileId);
      return { ok: true, sessionId };
    },

    /** Add a passkey in place: needs a live session on the profile; the opaque id stays the same. */
    async upgrade(a: any) {
      const p = profiles.get(a?.profileId);
      if (!p || !a.sessionId || legacySessions.get(String(a.sessionId)) !== a.profileId) return no('r12.no_session');
      const r = await passkeys.register({ sub: p.sub, credentialId: a.credentialId, userVerified: a.userVerified, attestation: 'none' });
      if (!r.ok) return r;
      p.claimed = true;
      return { ok: true, sub: p.sub };
    },

    /** A name is never proof of who someone is. */
    async claim() {
      return no('r12.name_not_proof');
    },

    async adminClaim(a: any) {
      if (a?.by !== 'admin') return no('r12.admin_only');
      if (!a.proof || a.proof.kind !== 'out_of_band') return no('r12.proof_required');
      const p = profiles.get(a.profileId);
      if (!p) return no('r12.unknown_profile');
      p.claimed = true;
      return { ok: true, sub: p.sub };
    },

    /**
     * The checked profile claim, step 1. Needs a live session whose account holds the platform
     * profile-recovery role (a brand admin is not enough: profiles are not brand-owned), proof of
     * the out-of-band kind with a written note, and the address the person proved. It only
     * records a pending claim; a second person must confirm.
     */
    async claimByAdmin(a: any) {
      const who = await recoverer(a?.adminSessionId);
      if (!who.ok) return who;
      if (!a.proof || a.proof.kind !== 'out_of_band' || String(a.proof.note ?? '').trim() === '' || String(a?.address ?? '').trim() === '') return no('r12.proof_required');
      const p = profiles.get(a.profileId);
      if (!p) return no('r12.unknown_profile');
      if (heldBy(who.addresses, String(a.address))) return no('r12.address_is_staff');
      const now = deps.clock.now();
      for (const [k, c] of pending) if (now - c.at >= CLAIM_SECONDS) pending.delete(k);
      if (pending.size >= MAX_PENDING) return no('r12.too_many_pending');
      const claimId = randHex(16);
      pending.set(claimId, { profileId: a.profileId, address: String(a.address), starterSub: who.sub, starterPerson: who.person, starterAddresses: who.addresses, at: now });
      await svc.audit.record({ sub: who.sub, role: 'profile_recovery', event: 'admin_claim' });
      return { ok: true, pending: true, claimId, adminSub: who.sub };
    },

    /** Step 2: a different person with the same role confirms; the single-use enrolment link then goes to the proved address. */
    async confirmClaim(a: any) {
      const who = await recoverer(a?.adminSessionId);
      if (!who.ok) return who;
      const c = pending.get(String(a?.claimId));
      if (!c) return no('r12.unknown_claim');
      if (deps.clock.now() - c.at >= CLAIM_SECONDS) { pending.delete(String(a.claimId)); return no('r12.claim_expired'); }
      if (c.starterSub === who.sub || (who.person !== undefined && c.starterPerson === who.person)) return no('r12.same_person');
      if (heldBy(who.addresses, c.address) || heldBy(c.starterAddresses, c.address)) return no('r12.address_is_staff');
      const p = profiles.get(c.profileId);
      if (!p) return no('r12.unknown_profile');
      pending.delete(String(a.claimId));
      await svc.audit.record({ sub: who.sub, role: 'profile_recovery', event: 'admin_claim' });
      await svc.enrolment.issue({ sub: p.sub, address: c.address });
      return { ok: true, adminSub: who.sub };
    },

    /** The person enrols a passkey with the link. Only now is the profile claimed. */
    async enrol(a: any) {
      const link = await svc.enrolment.consume({ secret: a?.secret, peek: true });
      if (!link.ok) return link;
      if (a.userVerified !== true) return no('r11.user_verification');
      // Spend the link first (one atomic step), then register: a parallel call finds it gone.
      const spent = await svc.enrolment.consume({ secret: a.secret });
      if (!spent.ok) return spent;
      // The browser would bring the challenge, origin and rp id; this library stands in for it.
      const o = await passkeys.options({ sub: link.sub });
      const r = await passkeys.register({ sub: link.sub, credentialId: a.credentialId, userVerified: a.userVerified, attestation: 'none', challenge: o.challenge, origin: o.origin, rpId: o.rpId });
      if (!r.ok) return r;
      const p = [...profiles.values()].find((x) => x.sub === link.sub);
      if (p) p.claimed = true;
      return { ok: true, sub: link.sub };
    },

    async get(a: any) {
      const p = profiles.get(a?.profileId);
      if (!p) return no('r12.unknown_profile');
      return { ok: true, profileId: p.profileId, claimed: p.claimed, erased: p.erased, designations: [] as string[], role: undefined };
    },

    // A designation or a brand role needs an admin's grant; a claim never confers one.
    async addDesignation() { return no('r12.needs_admin_grant'); },
    async addRole() { return no('r12.needs_admin_grant'); },

    async screenText(a: any) {
      return { ok: true, text: a?.state === 'claimed' ? 'This profile is claimed.' : 'This profile is not claimed.' };
    },

    async erase(a: any) {
      const p = profiles.get(a?.profileId);
      if (!p) return no('r12.unknown_profile');
      const r = await svc.erasure.erase({ sub: p.sub });
      if (!r.ok) return r;
      p.erased = true;
      p.name = '';
      return { ok: true };
    },

    async reportContested(a: any) {
      if (!profiles.has(a?.profileId)) return no('r12.unknown_profile');
      reports.push({ profileId: a.profileId, note: String(a.note ?? '') });
      return { ok: true };
    },

    async reports() { return reports.map((r) => ({ ...r })); },
  };

  const passkeys = svc.passkeys;

  return {
    web,
    page,
    legacy,
    serviceCredentials: credentials,
    accounts: svc.accounts,
    brand: svc.brand,
    passkeys: svc.passkeys,
    recovery: { async channels() { return svc.recovery.channels(); } },
    audit: svc.audit,
    logs: svc.logs,
    validAfter: svc.validAfter,
    debug: {
      async dumpStore() {
        const s = await svc.debug.dumpStore();
        return { passkeys: s.passkeys, credentials: credentials.snapshot(), legacy: [...profiles.values()] };
      },
    },
  };
}
