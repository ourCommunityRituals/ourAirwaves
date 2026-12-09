/* eslint-disable @typescript-eslint/no-explicit-any */
// Hardening item 3 (Jon's review of #69): legacy.adminClaim believes the string by === 'admin'.
// claimByAdmin is the checked path a route may use: a real admin session plus recorded out-of-band proof.
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy } from './harness';
import { R2 } from './rule-ids';

const LEGACY = { profileId: 'legacy-9', name: 'DJ Example' };
const BOSS = { id: 'boss-9', memberships: [{ brand: 'brand-a', role: 'admin' }, { brand: 'brand-b', role: 'junior_admin' }, { brand: 'brand-c', role: 'read_only' }], addresses: ['boss9@mail.test'] };
const PROOF = { kind: 'out_of_band', note: 'checked by phone on 9 Dec' };

async function setup() {
  const w = world2();
  must(await w.w2.legacy.seed(LEGACY), 'seed a name-only profile');
  must(await w.svc.accounts.createMulti(BOSS), 'create the staff account');
  const as = async (brand: string) => must(await w.svc.brand.signIn({ accountId: BOSS.id, brand }), `sign in to ${brand}`).sessionId as string;
  return { ...w, as };
}

redDescribe('R12 checked admin claim (OW sign-in)', () => {
  it('a real admin session plus recorded out-of-band proof claims the profile, and the claim is audited (the base case)', async () => {
    const { w2, svc, as } = await setup();
    const r = must(await w2.legacy.claimByAdmin({ adminSessionId: await as('brand-a'), profileId: LEGACY.profileId, proof: PROOF }), 'a checked admin claim');
    expect.soft((await w2.legacy.get({ profileId: LEGACY.profileId })).claimed, 'the profile is claimed').toBe(true);
    const rows = await svc.audit.rows();
    const row = rows.find((x: any) => x.event === 'admin_claim');
    expect.soft(row, 'an audit row records the claim').toBeDefined();
    expect.soft(row?.sub, 'it names the admin, by opaque id').toBe(r.adminSub);
    expect.soft(JSON.stringify(row ?? {}).includes(PROOF.note), 'the proof note is not copied into the audit row').toBe(false);
  });

  it('a caller who only says they are an admin is refused: no session, an unknown session, or an ended session', async () => {
    const { w2, svc, as } = await setup();
    const ok = { profileId: LEGACY.profileId, proof: PROOF };
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: undefined, by: 'admin' }), R2.noSession, 'a claim naming admin with no session');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: 'made-up' }), R2.noSession, 'a claim with an unknown session');
    const sid = await as('brand-a');
    must(await svc.sessions.end({ sessionId: sid }), 'end the admin session');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: sid }), R2.noSession, 'a claim from an ended session');
  });

  it('only an admin role counts: a junior admin or read-only session is refused', async () => {
    const { w2, as } = await setup();
    const ok = { profileId: LEGACY.profileId, proof: PROOF };
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: await as('brand-b') }), R2.adminOnly, 'a junior admin session');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, adminSessionId: await as('brand-c') }), R2.adminOnly, 'a read-only session');
  });

  it('the proof must be recorded: none, the wrong kind, or an empty note is refused, and a refusal claims and audits nothing', async () => {
    const { w2, svc, as } = await setup();
    const sid = await as('brand-a');
    const ok = { adminSessionId: sid, profileId: LEGACY.profileId };
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, proof: undefined }), R2.proofRequired, 'no proof');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, proof: { kind: 'self_declared', note: 'trust me' } }), R2.proofRequired, 'the wrong kind of proof');
    refusedBy(await w2.legacy.claimByAdmin({ ...ok, proof: { kind: 'out_of_band', note: '   ' } }), R2.proofRequired, 'an empty note');
    expect.soft((await w2.legacy.get({ profileId: LEGACY.profileId })).claimed, 'still unclaimed').toBe(false);
    expect.soft((await svc.audit.rows()).some((x: any) => x.event === 'admin_claim'), 'no claim row').toBe(false);
  });

  it('an unknown profile is refused', async () => {
    const { w2, as } = await setup();
    refusedBy(await w2.legacy.claimByAdmin({ adminSessionId: await as('brand-a'), profileId: 'nobody', proof: PROOF }), R2.unknownProfile, 'an unknown profile');
  });
});
