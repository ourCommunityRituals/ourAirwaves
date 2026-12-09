/* eslint-disable @typescript-eslint/no-explicit-any */
// Jon's threat pass (9 Dec), items 9, 13, 11 and 14, each pinned by the test named here.
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy, ACCOUNT, signedIn } from './harness';
import { createIdentityService } from './under-test';

const GOOD = { kind: 'passkey', proof: 'valid' };
const PLAIN = { id: 'plain-b', brand: 'brand-a', role: 'read_only' as const, addresses: ['pb@mail.test'] };
const REC = (id: string) => ({ id, personId: `person-${id}`, platformRoles: ['profile_recovery'], memberships: [{ brand: 'brand-a', role: 'read_only' }], addresses: [`${id}@mail.test`] });

redDescribe('P2b threat fixes (OW sign-in)', () => {
  // ---- 9: ids and subs never collide ----
  it('item 9: an account id equal to an existing sub is refused, and a generated sub equal to an existing id is never used', async () => {
    const w = world2();
    const a = must(await w.svc.accounts.create({ ...PLAIN }), 'create an account');
    refusedBy(await w.svc.accounts.create({ id: a.sub, brand: 'brand-a', role: 'read_only' }), 'r1.id_taken', 'a new account whose id is the first account\'s sub');
    refusedBy(await w.svc.accounts.createMulti({ id: a.sub, memberships: [] }), 'r1.id_taken', 'the same through createMulti');
    const draws: string[] = ['fresh-sub-0-0123456789abcdef'];
    const svc = createIdentityService({
      clock: w.clock, mailer: { send: () => {} }, notifier: { notify: () => {} }, sleep: async () => {},
      newSub: () => draws.shift() ?? `fresh-sub-x-${draws.length}-0123456789abcdef`,
    });
    must(await svc.accounts.create({ id: 'other-id', brand: 'brand-a', role: 'read_only' }), 'an account with id "other-id"');
    // The first draw equals the id being created, the second equals an id already held.
    draws.push('taken-id', 'other-id', 'fresh-sub-1-0123456789abcdef');
    const first = must(await svc.accounts.create({ id: 'taken-id', brand: 'brand-a', role: 'read_only' }), 'an account whose id the first draw equals');
    expect.soft(first.sub, 'a sub is never the account\'s own id').not.toBe('taken-id');
    expect.soft(first.sub, 'and never an id already held').not.toBe('other-id');
  });

  it('item 9: a generator that only repeats a held sub makes the create refuse, in both creators', async () => {
    const w = world2();
    const svc = createIdentityService({
      clock: w.clock, mailer: { send: () => {} }, notifier: { notify: () => {} }, sleep: async () => {},
      newSub: () => 'dup-dup-dup-dup-dup-dup-dup-dup',
    });
    must(await svc.accounts.create({ id: 'g1', brand: 'brand-a', role: 'read_only' }), 'the first account takes the draw');
    refusedBy(await svc.accounts.create({ id: 'g2', brand: 'brand-a', role: 'read_only' }), 'r1.id_taken', 'create when every draw is held');
    refusedBy(await svc.accounts.createMulti({ id: 'g3', memberships: [] }), 'r1.id_taken', 'createMulti when every draw is held');
  });

  // ---- 13: erased and unknown read the same; erasure leaves nothing behind ----
  it('item 13: a sign-in or refresh for an erased account reads exactly like one for an unknown account, and the diagnostic log still says erased', async () => {
    const w = world2();
    const t = await signedIn(w.svc);
    must(await w.svc.erasure.erase({ sub: t.sub }), 'erase the account');
    const erased = await w.svc.signIn.attempt({ accountId: ACCOUNT.id, address: '203.0.113.9', credential: GOOD });
    const unknown = await w.svc.signIn.attempt({ accountId: 'never-existed', address: '203.0.113.9', credential: GOOD });
    refusedBy(erased, 'r6.bad_credential', 'an attempt as the erased account');
    expect.soft(JSON.stringify(erased), 'the same answer as for an unknown account').toBe(JSON.stringify(unknown));
    const erasedRefresh = await w.svc.refresh({ refreshToken: t.refreshToken });
    const unknownRefresh = await w.svc.refresh({ refreshToken: 'never-issued' });
    expect.soft(JSON.stringify(erasedRefresh), 'a refresh for the erased account reads like an unknown token').toBe(JSON.stringify(unknownRefresh));
    const events = (await w.svc.logs.diagnostic()).map((d: any) => d.event);
    expect.soft(events.includes('erased'), 'the diagnostic log keeps the erased event name').toBe(true);
  });

  it('item 13: erasure removes the passkey rows, enrolment links and pending claims of that account', async () => {
    const w = world2();
    for (const id of ['rec-a', 'rec-b']) must(await w.svc.accounts.createMulti(REC(id)), `create ${id}`);
    const seeded = must(await w.w2.legacy.seed({ profileId: 'legacy-e', name: 'DJ Erase' }), 'seed a profile');
    must(await w.w2.passkeys.register({ sub: seeded.sub, credentialId: 'pk-e', userVerified: true, attestation: 'none' }), 'register a passkey');
    must(await w.svc.enrolment.issue({ sub: seeded.sub, address: 'e@mail.test' }), 'issue an enrolment link');
    const as = async (id: string) => must(await w.svc.brand.signIn({ accountId: id, brand: 'brand-a' }), `sign ${id} in`).sessionId as string;
    const claim = must(await w.w2.legacy.claimByAdmin({ adminSessionId: await as('rec-a'), profileId: 'legacy-e', address: 'e@mail.test', proof: { kind: 'out_of_band', note: 'phone' } }), 'start a claim');
    must(await w.svc.erasure.erase({ sub: seeded.sub }), 'erase the profile account');
    const dump = await w.svc.debug.dumpStore();
    expect.soft(dump.passkeys.filter((r: any) => r.sub === seeded.sub).length, 'no passkey rows').toBe(0);
    expect.soft(dump.enrolLinks.filter(([, r]: any) => r.sub === seeded.sub).length, 'no enrolment links').toBe(0);
    refusedBy(await w.w2.legacy.confirmClaim({ adminSessionId: await as('rec-b'), claimId: claim.claimId }), 'r12.unknown_claim', 'confirming a claim for the erased profile');
  });

  // ---- 11: passkey registration needs a challenge, the right origin and rp id, and a new credential id ----
  it('item 11: a registration needs the challenge from options: single-use, for that account, and fresh', async () => {
    const w = world2();
    const a = must(await w.svc.accounts.create({ ...PLAIN }), 'create the account');
    const b = must(await w.svc.accounts.create({ id: 'plain-c', brand: 'brand-a', role: 'read_only', addresses: ['pc@mail.test'] }), 'a second account');
    const opts = must(await w.svc.passkeys.options({ sub: a.sub }), 'options');
    const base = { sub: a.sub, credentialId: 'pk-1', userVerified: true, attestation: 'none', origin: opts.origin, rpId: opts.rpId };
    refusedBy(await w.rawRegister({ ...base }), 'r11.challenge', 'no challenge');
    refusedBy(await w.rawRegister({ ...base, challenge: 'made-up' }), 'r11.challenge', 'a made-up challenge');
    const forB = must(await w.svc.passkeys.options({ sub: b.sub }), 'options for the other account');
    refusedBy(await w.rawRegister({ ...base, challenge: forB.challenge }), 'r11.challenge', 'a challenge issued for another account');
    must(await w.rawRegister({ ...base, challenge: opts.challenge }), 'the right challenge once (the base case)');
    refusedBy(await w.rawRegister({ ...base, credentialId: 'pk-2', challenge: opts.challenge }), 'r11.challenge', 'the same challenge again');
    const late = must(await w.svc.passkeys.options({ sub: a.sub }), 'fresh options');
    w.clock.advance(301);
    refusedBy(await w.rawRegister({ ...base, credentialId: 'pk-3', challenge: late.challenge }), 'r11.challenge', 'a challenge five minutes later');
  });

  it('item 11: the origin and rp id must match, and a credential id is held by one account only', async () => {
    const w = world2();
    const a = must(await w.svc.accounts.create({ ...PLAIN }), 'create the account');
    const b = must(await w.svc.accounts.create({ id: 'plain-c', brand: 'brand-a', role: 'read_only', addresses: ['pc@mail.test'] }), 'a second account');
    const go = async (sub: string, over: Record<string, unknown>) => {
      const o = must(await w.svc.passkeys.options({ sub }), 'options');
      return w.rawRegister({ sub, credentialId: 'pk-x', userVerified: true, attestation: 'none', origin: o.origin, rpId: o.rpId, challenge: o.challenge, ...over });
    };
    refusedBy(await go(a.sub, { origin: 'https://evil.test' }), 'r11.origin', 'a wrong origin');
    refusedBy(await go(a.sub, { rpId: 'evil.test' }), 'r11.rp_id', 'a wrong rp id');
    must(await go(a.sub, {}), 'a right registration (the base case)');
    refusedBy(await go(b.sub, {}), 'r11.credential_taken', 'the same credential id on another account');
    refusedBy(await go(a.sub, {}), 'r11.credential_taken', 'the same credential id again on the same account');
  });

  // ---- 14: a plain recovery link opens a re-enrolment, never a session ----
  it('item 14: using a recovery link on a non-admin account sends an enrolment link and hands back no session or sub', async () => {
    const w = world2();
    const acct = must(await w.svc.accounts.create({ ...PLAIN }), 'create the account');
    must(await w.svc.recovery.requestLink({ address: 'pb@mail.test' }), 'request a recovery link');
    const token = [...w.outbox].reverse().find((m) => m.kind === 'recovery_link')!.secret;
    const used = must(await w.svc.recovery.useLink({ token }), 'use the link');
    expect.soft(used.sub, 'no sub in the answer').toBeUndefined();
    expect.soft(used.sessionId, 'no session in the answer').toBeUndefined();
    expect.soft(used.status, 'it says what happens next').toBe('enrolment_link_sent');
    const mail = w.outbox.find((m) => m.kind === 'enrolment_link');
    expect.soft(mail?.to, 'the enrolment link goes to the address the recovery link was sent to').toBe('pb@mail.test');
    const enrolled = must(await w.svc.enrolment.consume({ secret: mail!.secret }), 'the link opens an enrolment for the account');
    expect.soft(enrolled.sub).toBe(acct.sub);
  });
});
