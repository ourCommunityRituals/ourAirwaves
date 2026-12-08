/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect } from 'vitest';
import { makeWorld, must, signedIn, pkcePair, CLIENT, ACCOUNT } from './born-red/ow-signin/harness';

// Refusals the sign-in rule tests do not reach: an unknown thing is refused by a
// named rule, and the limit store failing closed also covers backup codes.
const A = { ...ACCOUNT, addresses: ['a@mail.test'], passkeys: ['pk-1'] };

describe('identity service: unknown things and a failing store are refused by rule', () => {
  it('a code, refresh token, link or account nobody issued is refused', async () => {
    const { svc } = makeWorld();
    must(await svc.accounts.create(A), 'create');
    const { verifier, challenge } = pkcePair();
    const args = { responseType: 'code', clientId: CLIENT.id, redirectUri: CLIENT.redirect, state: 's', nonce: 'n', codeChallenge: challenge, codeChallengeMethod: 'S256' };
    expect(await svc.signIn.start({ ...args, accountId: 'nobody' })).toEqual({ ok: false, rule: 'r3.account' });
    expect(await svc.signIn.exchange({ code: 'x', clientId: CLIENT.id, redirectUri: CLIENT.redirect, codeVerifier: verifier, state: 's' })).toEqual({ ok: false, rule: 'r3.code_unknown' });
    expect(await svc.refresh({ refreshToken: 'x' })).toEqual({ ok: false, rule: 'r1.refresh_unknown' });
    expect(await svc.recovery.useLink({ token: 'x' })).toEqual({ ok: false, rule: 'r5.link_unknown' });
    expect(await svc.recovery.complete({ sub: A.id })).toEqual({ ok: false, rule: 'r5.no_recovery' });
    expect(await svc.roles.change({ sub: 'nobody', role: 'read_only' })).toEqual({ ok: false, rule: 'r1.unknown_account' });
    expect(await svc.erasure.erase({ sub: 'nobody' })).toEqual({ ok: false, rule: 'r1.unknown_account' });
    expect(await svc.passkeys.markLost({ sub: 'nobody' })).toEqual({ ok: false, rule: 'r1.unknown_account' });
    expect(await svc.recovery.completeOwner({ sub: 'nobody' })).toEqual({ ok: false, rule: 'r1.unknown_account' });
    expect(await svc.backupCodes.create({ sub: 'nobody' })).toEqual({ ok: false, rule: 'r5.unknown_account' });
    expect(await svc.backupCodes.use({ sub: 'nobody', code: 'x' })).toEqual({ ok: false, rule: 'r6.bad_credential' });
  });

  it('a person cannot end another person\'s session', async () => {
    const { svc } = makeWorld();
    const t = await signedIn(svc);
    must(await svc.accounts.create({ id: 'acct-b', brand: 'brand-a', role: 'read_only', addresses: ['b@mail.test'] }), 'create b');
    const b = await svc.accounts.create({ id: 'acct-b' });
    expect(await svc.sessions.end({ by: 'person', sessionId: t.sessionId, sub: b.sub })).toEqual({ ok: false, rule: 'r1.session_unknown' });
    expect(await svc.sessions.end({ by: 'person', sessionId: 'nope', sub: t.sub })).toEqual({ ok: false, rule: 'r1.session_unknown' });
  });

  it('backup codes fail closed when the limit store is down', async () => {
    const { svc, limitStore } = makeWorld();
    must(await svc.accounts.create(A), 'create');
    const set = must(await svc.backupCodes.create({ sub: A.id }), 'codes');
    limitStore.down = true;
    expect(await svc.backupCodes.use({ sub: A.id, code: set.codes[0] })).toEqual({ ok: false, rule: 'r6.store_down' });
  });

  it('an erased account refuses a refresh and a sign-in start by rule', async () => {
    const { svc } = makeWorld();
    const t = await signedIn(svc);
    must(await svc.erasure.erase({ sub: t.sub }), 'erase');
    expect((await svc.refresh({ refreshToken: t.refreshToken })).ok).toBe(false);
    const { challenge } = pkcePair();
    expect(await svc.signIn.start({ responseType: 'code', clientId: CLIENT.id, redirectUri: CLIENT.redirect, state: 's', nonce: 'n', codeChallenge: challenge, codeChallengeMethod: 'S256', accountId: ACCOUNT.id })).toEqual({ ok: false, rule: 'r3.account' });
  });
});
