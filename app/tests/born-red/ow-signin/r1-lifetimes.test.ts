/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, makeWorld, must, refusedBy, signedIn, decodePayload, ACCOUNT } from './harness';
import { R } from './rule-ids';

redDescribe('R1 lifetimes and revocation (OW sign-in service)', () => {
  it('an access token lives 600 seconds or less', async () => {
    const { svc } = makeWorld();
    const t = await signedIn(svc);
    const p = decodePayload(t.accessToken);
    expect.soft(p.exp - p.iat, 'access token lifetime in seconds').toBeGreaterThan(0);
    expect.soft(p.exp - p.iat, 'access token lifetime in seconds').toBeLessThanOrEqual(600);
  });

  it('a refresh token used twice ends that session family', async () => {
    const { svc } = makeWorld();
    const t = await signedIn(svc);
    const next = must(await svc.refresh({ refreshToken: t.refreshToken }), 'the first use of a refresh token');
    refusedBy(await svc.refresh({ refreshToken: t.refreshToken }), R.refreshReuse, 'the same refresh token used again');
    refusedBy(await svc.refresh({ refreshToken: next.refreshToken }), R.sessionEnded, 'the newer refresh token after a reuse');
  });

  it('an ended session is refused, whether the person or an admin ended it', async () => {
    for (const ender of ['person', 'admin'] as const) {
      const { svc } = makeWorld();
      const t = await signedIn(svc);
      must(await svc.refresh({ refreshToken: t.refreshToken }), `${ender} case: the session works before it is ended`);
      must(await svc.sessions.end({ by: ender, sessionId: t.sessionId, sub: t.sub }), `${ender} ends the session`);
      refusedBy(await svc.refresh({ refreshToken: t.refreshToken }), R.sessionEnded, `${ender} case: refresh after the end`);
    }
  });

  it.each([
    ['a role change', (svc: any, sub: string) => svc.roles.change({ sub, role: 'read_only' })],
    ['an erasure', (svc: any, sub: string) => svc.erasure.erase({ sub })],
    ['an owner recovery', (svc: any, sub: string) => svc.recovery.completeOwner({ sub })],
    ['a lost passkey', (svc: any, sub: string) => svc.passkeys.markLost({ sub })],
  ])('%s sets the valid-after stamp: an older token, refresh token and session are refused', async (_n, act) => {
    const erased = _n === 'an erasure';
    const { svc } = makeWorld();
    const t = await signedIn(svc);
    must(await act(svc, t.sub), 'the event is recorded');
    refusedBy(await svc.verify(t.accessToken), 'tc.valid_after', 'the access token issued before the stamp');
    refusedBy(await svc.refresh({ refreshToken: t.refreshToken }), erased ? 'r1.refresh_unknown' : R.validAfterRefresh, 'the refresh token issued before the stamp (after an erasure it reads like an unknown token)');
  });

  it('a token issued at the stamp second is refused and one issued a second later is accepted', async () => {
    const { svc, clock } = makeWorld();
    const t = await signedIn(svc);
    must(await svc.roles.change({ sub: t.sub, role: 'junior_admin' }), 'the role change');
    refusedBy(await svc.verify(t.accessToken), 'tc.valid_after', 'a token from the same second as the stamp');
    clock.advance(1);
    const fresh = await signedIn(svc, { ...ACCOUNT, id: 'acct-a' });
    expect.soft(Number(decodePayload(fresh.accessToken).iat ?? -1), 'a new token is issued at least a second after the stamp').toBeGreaterThanOrEqual(Number(decodePayload(t.accessToken).iat ?? 0) + 1);
    must(await svc.verify(fresh.accessToken), 'a token a second after the stamp');
  });

  it('an erased id stays refused after the access lifetime, and its entry holds only the id and a time', async () => {
    const { svc, clock } = makeWorld();
    const t = await signedIn(svc);
    must(await svc.erasure.erase({ sub: t.sub }), 'the erasure');
    clock.advance(601);
    refusedBy(await svc.verify(t.accessToken), 'tc.time', 'the old token after the access lifetime (expired: time is checked before valid-after, contract order)');
    clock.advance(60 * 60 * 24 * 30);
    refusedBy(await svc.signIn.attempt({ accountId: ACCOUNT.id, address: '203.0.113.9', credential: { kind: 'passkey', proof: 'valid' } }), R.badCredential, 'a sign-in as the erased id a month later (reads like an unknown account)');
    const entry = await svc.validAfter.entry(t.sub);
    expect.soft(Object.keys(entry ?? {}).sort(), 'the stamp entry holds the id and a time and nothing else').toEqual(['sub', 'validAfter']);
  });

  it('a changed stamp is seen within 60 seconds', async () => {
    const { svc, clock } = makeWorld();
    const t = await signedIn(svc);
    must(await svc.verify(t.accessToken), 'the token before any stamp (fills the cache)');
    must(await svc.validAfter.set({ sub: t.sub, at: clock.now() + 1 }), 'the stamp is set');
    clock.advance(61);
    refusedBy(await svc.verify(t.accessToken), 'tc.valid_after', 'the token 61 seconds after the stamp changed');
  });
});
