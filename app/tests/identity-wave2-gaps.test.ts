/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect } from 'vitest';
import { world2, must, signedIn } from './born-red/ow-signin-wave2/harness';

// Refusals the wave 2 rule tests do not reach: an unknown thing is refused by a
// named rule, never accepted and never thrown.
const ORIGIN = 'https://identity.ow.test';

describe('wave 2 surfaces: unknown things are refused by rule', () => {
  it('legacy profile calls on an unknown profile are refused', async () => {
    const { w2 } = world2();
    const refused = { ok: false, rule: 'r12.unknown_profile' };
    expect(await w2.legacy.openSession({ profileId: 'nope' })).toEqual(refused);
    expect(await w2.legacy.get({ profileId: 'nope' })).toEqual(refused);
    expect(await w2.legacy.erase({ profileId: 'nope' })).toEqual(refused);
    expect(await w2.legacy.reportContested({ profileId: 'nope', note: 'x' })).toEqual(refused);
    expect(await w2.legacy.adminClaim({ profileId: 'nope', by: 'admin', proof: { kind: 'out_of_band' } })).toEqual(refused);
    expect(await w2.legacy.upgrade({ profileId: 'nope', sessionId: 'x', credentialId: 'c', userVerified: true })).toEqual({ ok: false, rule: 'r12.no_session' });
  });

  it('a session from another profile cannot claim a profile', async () => {
    const { w2 } = world2();
    must(await w2.legacy.seed({ profileId: 'p1', name: 'One' }), 'seed p1');
    must(await w2.legacy.seed({ profileId: 'p2', name: 'Two' }), 'seed p2');
    const s2 = must(await w2.legacy.openSession({ profileId: 'p2' }), 'a session on p2');
    expect(await w2.legacy.upgrade({ profileId: 'p1', sessionId: s2.sessionId, credentialId: 'c', userVerified: true })).toEqual({ ok: false, rule: 'r12.no_session' });
  });

  it('the identity origin answers only its own sign-in page', async () => {
    const { w2 } = world2();
    expect(await w2.page.handle({ url: 'https://other.example/sign-in' })).toEqual({ ok: false, rule: 'r14.wrong_origin' });
    expect(await w2.page.handle({ url: `${ORIGIN}/nothing-here` })).toEqual({ ok: false, rule: 'r14.not_found' });
  });

  it('the callback redirect needs a session', async () => {
    const { w2 } = world2();
    expect(await w2.web.callbackRedirect({})).toEqual({ ok: false, rule: 'r4.no_session' });
  });

  it('brand sign-in is refused for a brand the account is not in, and an unknown account', async () => {
    const { w2 } = world2();
    must(await w2.accounts.createMulti({ id: 'm', memberships: [{ brand: 'brand-a', role: 'admin' }], addresses: [] }), 'create');
    expect(await w2.brand.signIn({ accountId: 'm', brand: 'brand-b' })).toEqual({ ok: false, rule: 'r10.not_member' });
    expect(await w2.brand.signIn({ accountId: 'nobody', brand: 'brand-a' })).toEqual({ ok: false, rule: 'r10.not_member' });
  });

  it('passkey calls on an unknown account are refused', async () => {
    const { w2 } = world2();
    const refused = { ok: false, rule: 'r11.unknown_account' };
    expect(await w2.passkeys.options({ sub: 'nobody' })).toEqual(refused);
    expect(await w2.passkeys.register({ sub: 'nobody', credentialId: 'c', userVerified: true, attestation: 'none' })).toEqual(refused);
    expect(await w2.passkeys.status({ sub: 'nobody' })).toEqual(refused);
  });

  it('a recovery channel other than email is refused', async () => {
    const { svc } = world2();
    expect(await svc.recovery.requestLink({ address: 'a@mail.test', channel: 'voice' })).toEqual({ ok: false, rule: 'r11.channel' });
  });

  it('service credentials: unknown id, a second create, and a rotation without an overlap are refused', async () => {
    const { w2 } = world2();
    expect(await w2.serviceCredentials.use({ id: 'nope', secret: 'x', edge: 'E11' })).toEqual({ ok: false, rule: 'r13.bad_credential' });
    expect(await w2.serviceCredentials.revoke({ id: 'nope' })).toEqual({ ok: false, rule: 'r13.bad_credential' });
    const c = must(await w2.serviceCredentials.create({ edge: 'E11' }), 'create');
    expect(await w2.serviceCredentials.create({ edge: 'E11' })).toEqual({ ok: false, rule: 'r13.two_live' });
    expect(await w2.serviceCredentials.rotate({ edge: 'E11', scheduled: true, overlapSeconds: 0 })).toEqual({ ok: false, rule: 'r13.overlap' });
    expect(c.id).toBeDefined();
  });

  it('a session audit row is written for a brand sign-in too', async () => {
    const { svc, w2 } = world2();
    const t = await signedIn(svc);
    expect((await w2.audit.rows()).some((r: any) => r.sub === t.sub)).toBe(true);
  });
});
