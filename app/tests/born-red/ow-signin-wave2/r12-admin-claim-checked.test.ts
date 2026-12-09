/* eslint-disable @typescript-eslint/no-explicit-any */
// Hardening item 3 (Jon's review of #69 and #73). legacy.adminClaim believes the string by === 'admin'.
// The checked path: a platform profile-recovery role (never a brand admin), proof confirmed by a SECOND
// person, and an end that sends a single-use enrolment link to the address the person proved, never a
// passkey set by the admin. The profile is "claimed" only once the person has enrolled.
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy } from './harness';
import { R2 } from './rule-ids';

const LEGACY = { profileId: 'legacy-9', name: 'DJ Example' };
const ADDRESS = 'dj.example@mail.test';
const PROOF = { kind: 'out_of_band', note: 'checked by phone on 9 Dec' };
const ENROL_SECONDS = 900;
const CLAIM_SECONDS = 24 * 60 * 60;
const MAX_PENDING = 20;
const mk = (id: string, platformRoles: string[], role = 'read_only') => ({ id, personId: `person-${id}`, platformRoles, memberships: [{ brand: 'brand-a', role }], addresses: [`${id}@mail.test`] });

async function setup() {
  const w = world2();
  must(await w.w2.legacy.seed(LEGACY), 'seed a name-only profile');
  for (const a of [mk('rec-1', ['profile_recovery']), mk('rec-2', ['profile_recovery']), mk('brandadmin', [], 'admin'), mk('plain', [])]) {
    must(await w.svc.accounts.createMulti(a), `create ${a.id}`);
  }
  const as = async (id: string) => must(await w.svc.brand.signIn({ accountId: id, brand: 'brand-a' }), `sign ${id} in`).sessionId as string;
  const begin = async (by = 'rec-1') => await w.w2.legacy.claimByAdmin({ adminSessionId: await as(by), profileId: LEGACY.profileId, address: ADDRESS, proof: PROOF });
  return { ...w, as, begin };
}

redDescribe('R12 checked profile claim (OW sign-in)', () => {
  it('two profile-recovery people, proof, and one enrolment link: the full path (the base case)', async () => {
    const { w2, svc, outbox, as, begin } = await setup();
    const started = must(await begin('rec-1'), 'the first person starts the claim');
    expect.soft(started.pending, 'the claim waits for a second person').toBe(true);
    expect.soft(outbox.filter((m) => m.kind === 'enrolment_link').length, 'no link goes out yet').toBe(0);
    const done = must(await w2.legacy.confirmClaim({ adminSessionId: await as('rec-2'), claimId: started.claimId }), 'the second person confirms');
    expect.soft(JSON.stringify(done).includes('enrol'), 'the answer carries no link or secret').toBe(false);
    const mails = outbox.filter((m) => m.kind === 'enrolment_link');
    expect.soft(mails.length, 'one enrolment link goes out').toBe(1);
    expect.soft(mails[0]?.to, 'to the address the person proved').toBe(ADDRESS);
    expect.soft((await w2.legacy.get({ profileId: LEGACY.profileId })).claimed, 'not claimed until the person enrols').toBe(false);
    const up = must(await w2.legacy.enrol({ secret: mails[0]!.secret, credentialId: 'pk-new', userVerified: true }), 'the person enrols with the link');
    expect.soft((await w2.legacy.get({ profileId: LEGACY.profileId })).claimed, 'claimed once enrolled').toBe(true);
    const rows = await svc.audit.rows();
    expect.soft(rows.filter((x: any) => x.event === 'admin_claim').map((x: any) => x.sub).sort(), 'both people are in the audit by opaque id').toEqual([started.adminSub, done.adminSub].sort());
    expect.soft(JSON.stringify(rows).includes(PROOF.note), 'the note is not in the audit').toBe(false);
    expect(up.sub).toBeDefined();
  });

  it('only a platform profile-recovery role may start or confirm: a brand admin or anyone else is refused', async () => {
    const { w2, as, begin } = await setup();
    const ok = { profileId: LEGACY.profileId, address: ADDRESS, proof: PROOF };
    refusedBy(await begin('brandadmin'), R2.recoveryRole, 'a brand admin starting a claim');
    refusedBy(await begin('plain'), R2.recoveryRole, 'a plain member starting a claim');
    const started = must(await begin('rec-1'), 'a recovery person starts one (the base case)');
    refusedBy(await w2.legacy.confirmClaim({ adminSessionId: await as('brandadmin'), claimId: started.claimId }), R2.recoveryRole, 'a brand admin confirming');
    expect(ok).toBeDefined();
  });

  it('a caller who only says they are an admin is refused: no session, an unknown session, or an ended session', async () => {
    const { w2, svc, as } = await setup();
    const ok = { profileId: LEGACY.profileId, address: ADDRESS, proof: PROOF };
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: undefined, by: 'admin' }), R2.noSession, 'a claim naming admin with no session');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: 'made-up' }), R2.noSession, 'a claim with an unknown session');
    const sid = await as('rec-1');
    must(await svc.sessions.end({ sessionId: sid }), 'end the session');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: sid }), R2.noSession, 'a claim from an ended session');
  });

  it('two people, never the same one: the starter cannot confirm, even from a second session', async () => {
    const { w2, as, begin } = await setup();
    const started = must(await begin('rec-1'), 'start');
    refusedBy(await w2.legacy.confirmClaim({ adminSessionId: await as('rec-1'), claimId: started.claimId }), R2.samePerson, 'the starter confirming from a new session');
    refusedBy(await w2.legacy.confirmClaim({ adminSessionId: await as('rec-2'), claimId: 'no-such-claim' }), R2.unknownClaim, 'an unknown claim');
  });

  it('the proof must be recorded: none, the wrong kind, an empty note, or no address is refused, and nothing is started', async () => {
    const { w2, outbox, as } = await setup();
    const sid = await as('rec-1');
    const ok = { adminSessionId: sid, profileId: LEGACY.profileId, address: ADDRESS, proof: PROOF };
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, proof: undefined }), R2.proofRequired, 'no proof');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, proof: { kind: 'self_declared', note: 'trust me' } }), R2.proofRequired, 'the wrong kind of proof');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, proof: { kind: 'out_of_band', note: '   ' } }), R2.proofRequired, 'an empty note');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, address: '' }), R2.proofRequired, 'no address the person proved');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, profileId: 'nobody' }), R2.unknownProfile, 'an unknown profile');
    expect.soft(outbox.length, 'nothing was sent').toBe(0);
  });

  it('the enrolment link is single-use, short-lived, hashed at rest, and every failure reads the same', async () => {
    const { w2, svc, clock, outbox, as, begin } = await setup();
    const started = must(await begin('rec-1'), 'start');
    must(await w2.legacy.confirmClaim({ adminSessionId: await as('rec-2'), claimId: started.claimId }), 'confirm');
    const secret = outbox.find((m) => m.kind === 'enrolment_link')!.secret;
    const dump = JSON.stringify([await svc.debug.dumpStore(), await w2.debug.dumpStore(), await svc.logs.diagnostic()]);
    expect.soft(dump.includes(String(secret)), 'the link secret is stored and logged nowhere').toBe(false);
    const bad = await w2.legacy.enrol({ secret: 'wrong', credentialId: 'pk-x', userVerified: true });
    refusedBy(bad, R2.enrolLink, 'a wrong link');
    refusedBy(await w2.legacy.enrol({ secret, credentialId: 'pk-x', userVerified: false }), R2.userVerification, 'a right link without user verification');
    must(await w2.legacy.enrol({ secret, credentialId: 'pk-1', userVerified: true }), 'the right link, once');
    const used = await w2.legacy.enrol({ secret, credentialId: 'pk-2', userVerified: true });
    refusedBy(used, R2.enrolLink, 'the same link again');
    expect.soft(JSON.stringify(used), 'a used link reads the same as a wrong one').toBe(JSON.stringify(bad));
    const w = await setup();
    const s2 = must(await w.begin('rec-1'), 'start again');
    must(await w.w2.legacy.confirmClaim({ adminSessionId: await w.as('rec-2'), claimId: s2.claimId }), 'confirm again');
    const sec2 = w.outbox.find((m) => m.kind === 'enrolment_link')!.secret;
    w.clock.advance(ENROL_SECONDS + 1);
    const late = await w.w2.legacy.enrol({ secret: sec2, credentialId: 'pk-3', userVerified: true });
    refusedBy(late, R2.enrolLink, 'an expired link');
    expect.soft(JSON.stringify(late), 'an expired link reads the same as a wrong one').toBe(JSON.stringify(bad));
    expect(clock).toBeDefined();
  });

  it('a pending claim expires after 24 hours, and the number of pending claims is bounded', async () => {
    const { w2, clock, as, begin } = await setup();
    const started = must(await begin('rec-1'), 'start');
    clock.advance(CLAIM_SECONDS + 1);
    refusedBy(await w2.legacy.confirmClaim({ adminSessionId: await as('rec-2'), claimId: started.claimId }), R2.claimExpired, 'confirming a claim a day later');
    const w = await setup();
    for (let i = 0; i < MAX_PENDING; i++) {
      must(await w.w2.legacy.claimByAdmin({ adminSessionId: await w.as('rec-1'), profileId: LEGACY.profileId, address: `p${i}@mail.test`, proof: PROOF }), `pending claim ${i + 1}`);
    }
    refusedBy(await w.begin('rec-1'), R2.tooManyPending, 'one more than the bound');
    w.clock.advance(CLAIM_SECONDS + 1);
    must(await w.begin('rec-1'), 'expired claims no longer count against the bound');
  });

  it('the proved address may not be held by either of the two admins', async () => {
    const { w2, as } = await setup();
    const ok = { profileId: LEGACY.profileId, proof: PROOF };
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: await as('rec-1'), address: 'rec-1@mail.test' }), R2.staffAddress, 'the starter\'s own address');
    const started = must(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: await as('rec-1'), address: 'rec-2@mail.test' }), 'an address the starter does not hold (the base case for the starter)');
    refusedBy(await w2.legacy.confirmClaim({ adminSessionId: await as('rec-2'), claimId: started.claimId }), R2.staffAddress, 'the confirmer holding the proved address');
  });

  it('confirming a claim notifies every contact already on the profile, as owner recovery does', async () => {
    const w = world2();
    must(await w.w2.legacy.seed({ profileId: 'legacy-contacts', name: 'DJ Old', contacts: ['old@mail.test'] }), 'seed a profile with a contact');
    for (const a of [mk('rec-1', ['profile_recovery']), mk('rec-2', ['profile_recovery'])]) must(await w.svc.accounts.createMulti(a), `create ${a.id}`);
    const as = async (id: string) => must(await w.svc.brand.signIn({ accountId: id, brand: 'brand-a' }), `sign ${id} in`).sessionId as string;
    const started = must(await w.w2.legacy.claimByAdmin({ adminSessionId: await as('rec-1'), profileId: 'legacy-contacts', address: ADDRESS, proof: PROOF }), 'start');
    expect.soft(w.outbox.some((m) => m.kind === 'claim_notice'), 'no notice at the start').toBe(false);
    must(await w.w2.legacy.confirmClaim({ adminSessionId: await as('rec-2'), claimId: started.claimId }), 'confirm');
    const notice = w.outbox.find((m) => m.kind === 'claim_notice');
    expect.soft(notice?.to, 'the old contact is told').toBe('old@mail.test');
    expect.soft(notice?.secret, 'the notice carries no secret').toBeUndefined();
  });

  it('one person, one account in the role: a second account for the same person cannot be granted it', async () => {
    const { svc } = await setup();
    const twin = { id: 'rec-1-twin', personId: 'person-rec-1', platformRoles: ['profile_recovery'], memberships: [{ brand: 'brand-a', role: 'read_only' }], addresses: ['twin@mail.test'] };
    refusedBy(await svc.accounts.createMulti(twin), R2.onePerPerson, 'a second account for the same person holding the role');
    must(await svc.accounts.createMulti({ ...twin, platformRoles: [] }), 'the same account without the role (the base case)');
    refusedBy(await svc.roles.grantPlatform({ sub: (await svc.accounts.createMulti({ ...twin, id: 'rec-1-twin' })).sub, role: 'profile_recovery' }), R2.onePerPerson, 'granting it afterwards');
  });
});
