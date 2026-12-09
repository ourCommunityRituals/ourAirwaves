/* eslint-disable @typescript-eslint/no-explicit-any */
// Jon's threat pass (9 Dec), must-fix items 1 to 6, each pinned by the test named here.
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy, ACCOUNT, CLIENT, pkcePair, signedIn } from './harness';
import { R2 } from './rule-ids';

const GOOD = { kind: 'passkey', proof: 'valid' };
const OWNER = { id: 'owner-9', brand: 'brand-a', role: 'admin' as const, addresses: ['o9a@mail.test', 'o9b@mail.test'], passkeys: ['pk-9a', 'pk-9b'] };
const startArgs = (accountId: string, over: Record<string, unknown> = {}) => {
  const { verifier, challenge } = pkcePair();
  return { verifier, args: { responseType: 'code', clientId: CLIENT.id, redirectUri: CLIENT.redirect, state: 's', nonce: 'n', codeChallenge: challenge, codeChallengeMethod: 'S256', accountId, ...over } };
};
const N = 8;
const oks = (rs: any[]) => rs.filter((r) => r?.ok === true).length;

async function withAccount() {
  const w = world2();
  must(await w.svc.accounts.create({ ...ACCOUNT, addresses: ['a@mail.test'] }), 'create the account');
  return w;
}

redDescribe('P1 threat fixes (OW sign-in)', () => {
  // ---- 1: a code is issued only on the back of a successful attempt ----
  it('item 1: a start with no successful attempt is refused; the proof is single-use, short, and bound to its account', async () => {
    const w = await withAccount();
    must(await w.svc.accounts.create({ id: 'acct-2', brand: 'brand-a', role: 'read_only', addresses: ['b@mail.test'] }), 'a second account');
    refusedBy(await w.rawStart(startArgs(ACCOUNT.id).args), R2.noProof, 'a start with no proof at all');
    refusedBy(await w.rawStart({ ...startArgs(ACCOUNT.id).args, proof: 'made-up' }), R2.noProof, 'a start with a made-up proof');
    const bad = await w.svc.signIn.attempt({ accountId: ACCOUNT.id, address: 'x', credential: { kind: 'passkey', proof: 'nope' } });
    refusedBy(bad, 'r6.bad_credential', 'a failed attempt');
    expect.soft(bad.proof, 'a failed attempt hands out no proof').toBeUndefined();
    const good = must(await w.svc.signIn.attempt({ accountId: ACCOUNT.id, address: 'x', credential: GOOD }), 'a good attempt (the base case)');
    refusedBy(await w.rawStart({ ...startArgs('acct-2').args, proof: good.proof }), R2.noProof, 'the proof for another account');
    must(await w.rawStart({ ...startArgs(ACCOUNT.id).args, proof: good.proof }), 'the right proof once');
    refusedBy(await w.rawStart({ ...startArgs(ACCOUNT.id).args, proof: good.proof }), R2.noProof, 'the same proof again');
    const late = must(await w.svc.signIn.attempt({ accountId: ACCOUNT.id, address: 'x', credential: GOOD }), 'another good attempt');
    w.clock.advance(61);
    refusedBy(await w.rawStart({ ...startArgs(ACCOUNT.id).args, proof: late.proof }), R2.noProof, 'a proof a minute later');
  });

  // ---- 2: double spends ----
  it('item 2: N parallel exchanges of one code give exactly one set of tokens', async () => {
    const w = await withAccount();
    const { verifier, args } = startArgs(ACCOUNT.id);
    const s = must(await w.svc.signIn.start(args), 'start');
    const rs = await Promise.all(Array.from({ length: N }, () => w.svc.signIn.exchange({ code: s.code, clientId: CLIENT.id, redirectUri: CLIENT.redirect, codeVerifier: verifier, state: 's' })));
    expect.soft(oks(rs), 'exactly one exchange wins').toBe(1);
  });

  it('item 2: N parallel refreshes of one token rotate once, and the losers end the family', async () => {
    const w = await withAccount();
    const t = await signedIn(w.svc);
    const rs = await Promise.all(Array.from({ length: N }, () => w.svc.refresh({ refreshToken: t.refreshToken })));
    expect.soft(oks(rs), 'exactly one refresh wins').toBe(1);
    expect.soft((await w.svc.sessions.alive({ sessionId: t.sessionId })).alive, 'the reuse ended the family').toBe(false);
  });

  it('item 2: N parallel uses of one backup code, one enrolment link, and one enrol each succeed once', async () => {
    const w = await withAccount();
    const acct = must(await w.svc.accounts.create({ id: 'plain-9', brand: 'brand-a', role: 'read_only', addresses: ['p9@mail.test'] }), 'a plain account');
    const set = must(await w.svc.backupCodes.create({ sub: acct.sub }), 'make backup codes');
    const rs = await Promise.all(Array.from({ length: N }, () => w.svc.backupCodes.use({ sub: acct.sub, code: set.codes[0] })));
    expect.soft(oks(rs), 'exactly one backup-code use wins').toBe(1);

    must(await w.svc.enrolment.issue({ sub: acct.sub, address: 'new@mail.test' }), 'issue an enrolment link');
    const secret = w.outbox.find((m) => m.kind === 'enrolment_link')!.secret;
    const rs2 = await Promise.all(Array.from({ length: N }, () => w.svc.enrolment.consume({ secret })));
    expect.soft(oks(rs2), 'exactly one enrolment consume wins').toBe(1);

    const seeded = must(await w.w2.legacy.seed({ profileId: 'legacy-race', name: 'DJ Race' }), 'seed a legacy profile');
    must(await w.svc.enrolment.issue({ sub: seeded.sub, address: 'race@mail.test' }), 'issue its enrolment link');
    const link = [...w.outbox].reverse().find((m) => m.kind === 'enrolment_link')!.secret;
    const rs3 = await Promise.all(Array.from({ length: N }, (_, i) => w.w2.legacy.enrol({ secret: link, credentialId: `pk-race-${i}`, userVerified: true })));
    expect.soft(oks(rs3), 'exactly one enrol wins').toBe(1);
    expect.soft((await w.svc.passkeys.status({ sub: seeded.sub })).count, 'and exactly one passkey is registered').toBe(1);
  });

  // ---- 3: owner recovery completion is bound and can be cancelled ----
  it('item 3: owner recovery completes only for the caller who started it, with the secret from start', async () => {
    const w = world2();
    must(await w.svc.accounts.create(OWNER), 'create the owner');
    const started = must(await w.svc.recovery.start({ address: 'o9a@mail.test' }), 'start');
    const unknown = must(await w.svc.recovery.start({ address: 'nobody@mail.test' }), 'start for an unknown address');
    expect.soft(typeof started.secret === 'string' && started.secret.length >= 32, 'start hands the requester a secret').toBe(true);
    expect.soft(Object.keys(unknown).sort(), 'an unknown address gets the same shape of answer').toEqual(Object.keys(started).sort());
    const second = must(await w.svc.recovery.start({ address: 'o9a@mail.test' }), 'a second start by someone else');
    w.clock.advance(w.svc.recovery.delaySeconds);
    refusedBy(await w.svc.recovery.complete({ sub: OWNER.id, secret: second.secret }), R2.recoverySecret, 'the second starter taking the recovery over');
    refusedBy(await w.svc.recovery.complete({ sub: OWNER.id }), R2.recoverySecret, 'complete with only the sub');
    refusedBy(await w.svc.recovery.complete({ sub: OWNER.id, secret: 'guess' }), R2.recoverySecret, 'complete with a wrong secret');
    must(await w.svc.recovery.complete({ sub: OWNER.id, secret: started.secret }), 'complete with the secret from start (the base case)');
  });

  it('item 3: any existing address or passkey holder can cancel the wait, and a stranger cannot', async () => {
    const w = world2();
    must(await w.svc.accounts.create(OWNER), 'create the owner');
    const started = must(await w.svc.recovery.start({ address: 'o9a@mail.test' }), 'start');
    const notice = w.outbox.find((m) => m.kind === 'recovery_notice' && m.to === 'o9b@mail.test');
    expect.soft(typeof notice?.secret === 'string', 'each notice carries its cancel secret').toBe(true);
    refusedBy(await w.svc.recovery.cancel({ sub: OWNER.id, secret: 'guess' }), R2.cancelRefused, 'a cancel with a guessed secret');
    refusedBy(await w.svc.recovery.cancel({ sub: OWNER.id, credential: { ...GOOD, credentialId: 'pk-stranger' } }), R2.cancelRefused, 'a cancel with a passkey that is not on the account');
    must(await w.svc.recovery.cancel({ sub: OWNER.id, secret: notice!.secret }), 'a cancel from the notice by mail');
    w.clock.advance(w.svc.recovery.delaySeconds);
    refusedBy(await w.svc.recovery.complete({ sub: OWNER.id, secret: started.secret }), 'r5.no_recovery', 'complete after a cancel');

    const w2 = world2();
    must(await w2.svc.accounts.create(OWNER), 'create the owner again');
    const s2 = must(await w2.svc.recovery.start({ address: 'o9a@mail.test' }), 'start again');
    must(await w2.svc.recovery.cancel({ sub: OWNER.id, credential: { ...GOOD, credentialId: 'pk-9b' } }), 'a cancel by a passkey on the account');
    w2.clock.advance(w2.svc.recovery.delaySeconds);
    refusedBy(await w2.svc.recovery.complete({ sub: OWNER.id, secret: s2.secret }), 'r5.no_recovery', 'complete after a passkey cancel');
  });

  // ---- 4: brand from the reviewed host table ----
  it('item 4: a host is matched against the reviewed brand-host table, not read from its first label', async () => {
    const w = await withAccount();
    const t = await signedIn(w.svc);
    must(await w.w2.brand.checkRequest({ token: t.accessToken, host: 'brand-a.ow.test' }), 'a listed brand-a host (the base case)');
    for (const host of ['brand-a.evil.test', 'brand-a.ow.test.evil.test', 'brand-a', 'xbrand-a.ow.test']) {
      refusedBy(await w.w2.brand.checkRequest({ token: t.accessToken, host }), R2.brandHost, `an unlisted host ${host} with the right-looking label`);
    }
  });

  // ---- 5: verify takes the request brand and nothing else from the caller ----
  it('item 5: a caller cannot replace the key set, the clock, the stamp or the issuer through verify', async () => {
    const w = await withAccount();
    const t = await signedIn(w.svc);
    must(await w.svc.verify(t.accessToken, { keySet: {} }), 'a caller-supplied empty key set is ignored');
    w.clock.advance(5);
    must(await w.svc.roles.change({ sub: t.sub, role: 'read_only' }), 'change the role (stamps the account)');
    refusedBy(await w.svc.verify(t.accessToken, { validAfter: undefined }), 'tc.valid_after', 'a stamped token with the stamp wiped by the caller');
    const issued = w.clock.now();
    w.clock.advance(700);
    refusedBy(await w.svc.verify(t.accessToken, { now: issued }), 'tc.time', 'an expired token with the clock set back by the caller');
    refusedBy(await w.svc.verify(t.accessToken, { issuer: 'someone-else' }), 'tc.time', 'an expired token, issuer override ignored');
  });

  // ---- 6: stamps only go up ----
  it('item 6: a stamp never goes down', async () => {
    const w = await withAccount();
    const t = await signedIn(w.svc);
    await w.svc.validAfter.set({ sub: t.sub, at: 1000 });
    await w.svc.validAfter.set({ sub: t.sub, at: 500 });
    expect.soft((await w.svc.validAfter.entry(t.sub))?.validAfter, 'the lower write did not lower it').toBe(1000);
  });
});
