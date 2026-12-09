/* eslint-disable @typescript-eslint/no-explicit-any */
// Hardening item 2 (Jon's review of #69): the cookie map had no expiry, idle timeout or sign-out.
// Numbers are PROPOSED for Jon to confirm: idle 30 minutes, absolute 12 hours.
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy, signedIn, ACCOUNT } from './harness';
import { R2 } from './rule-ids';

const IDLE = 30 * 60;
const ABSOLUTE = 12 * 60 * 60;
const cookieValue = (header: string) => String(header).split(';')[0]!.split('=').slice(1).join('=');

async function open(world: ReturnType<typeof world2>, who: any = ACCOUNT) {
  const t = await signedIn(world.svc, who);
  const c = must(await world.w2.web.sessionCookie({ sessionId: t.sessionId }), 'issue the session cookie');
  return { t, value: cookieValue(c.header), header: String(c.header) };
}

redDescribe('R4 session lifetime and sign-out (OW sign-in)', () => {
  it('a fresh cookie resolves to its session (the base case)', async () => {
    const w = world2();
    const { t, value } = await open(w);
    const r = must(await w.w2.web.resolve({ cookie: value }), 'resolve a fresh cookie');
    expect(r.sessionId).toBe(t.sessionId);
  });

  it('an idle cookie stops working after the idle limit, and use inside the limit keeps it alive', async () => {
    const w = world2();
    const { value } = await open(w);
    w.clock.advance(IDLE - 60);
    must(await w.w2.web.resolve({ cookie: value }), 'use it just inside the idle limit');
    w.clock.advance(IDLE - 60);
    must(await w.w2.web.resolve({ cookie: value }), 'use it again: the idle clock restarted');
    w.clock.advance(IDLE + 1);
    refusedBy(await w.w2.web.resolve({ cookie: value }), R2.idle, 'a cookie unused past the idle limit');
  });

  it('a busy cookie still ends at the absolute limit', async () => {
    const w = world2();
    const { value } = await open(w);
    for (let s = 0; s < ABSOLUTE - 600; s += 600) {
      w.clock.advance(600);
      must(await w.w2.web.resolve({ cookie: value }), 'keep using it every ten minutes');
    }
    w.clock.advance(601);
    refusedBy(await w.w2.web.resolve({ cookie: value }), R2.absolute, 'a cookie used constantly but past the absolute limit');
  });

  it('sign-out clears the cookie, ends the session and kills the refresh token', async () => {
    const w = world2();
    const { t, value } = await open(w);
    const out = must(await w.w2.web.signOut({ cookie: value }), 'sign out');
    const h = String(out.header ?? '');
    expect.soft(h.startsWith('__Host-ow_session=;'), 'the clearing header empties the same cookie name').toBe(true);
    expect.soft(/Max-Age=0/i.test(h), 'and expires it now').toBe(true);
    for (const a of ['Secure', 'HttpOnly', 'Path=/', 'SameSite=']) expect.soft(h.includes(a), `the clearing header keeps ${a}`).toBe(true);
    refusedBy(await w.w2.web.resolve({ cookie: value }), R2.unknownCookie, 'the signed-out cookie');
    const again = await w.svc.sessions.refresh({ refreshToken: t.refreshToken });
    expect.soft(again.ok, 'the refresh token no longer works').toBe(false);
    expect.soft(again.rule, 'because the session ended').toBe('r1.session_ended');
  });

  it('a session ended on the service side (reuse, recovery, sign-out elsewhere) stops the cookie too', async () => {
    const w = world2();
    const { t, value } = await open(w);
    must(await w.svc.sessions.end({ sessionId: t.sessionId }), 'end the session in the service');
    refusedBy(await w.w2.web.resolve({ cookie: value }), R2.sessionEnded, 'a cookie whose session the service ended');
  });

  it('signing out takes only your own session; an unknown or stale cookie signs nobody out', async () => {
    const w = world2();
    const mine = await open(w);
    const other = await open(w, { ...ACCOUNT, id: 'acct-other' });
    refusedBy(await w.w2.web.signOut({ cookie: 'not-a-real-cookie' }), R2.unknownCookie, 'sign-out with an unknown cookie');
    must(await w.w2.web.signOut({ cookie: mine.value }), 'sign out my session');
    must(await w.w2.web.resolve({ cookie: other.value }), 'the other session is untouched');
  });

  it('the diagnostic log never holds the cookie value after sign-out', async () => {
    const w = world2();
    const { value } = await open(w);
    must(await w.w2.web.signOut({ cookie: value }), 'sign out');
    const log = JSON.stringify(await w.svc.logs.diagnostic());
    expect.soft(log.includes(value), 'no cookie value in the log').toBe(false);
  });
});
