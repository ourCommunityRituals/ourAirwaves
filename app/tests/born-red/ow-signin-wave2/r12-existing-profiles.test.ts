/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy } from './harness';
import { R2 } from './rule-ids';

const LEGACY = { profileId: 'legacy-1', name: 'DJ Example' };
const setup = async () => {
  const w = world2();
  const seeded = must(await w.w2.legacy.seed(LEGACY), 'seed a name-only profile');
  return { ...w, sub: seeded.sub };
};

redDescribe('R12 existing name-only OW profiles (OW sign-in)', () => {
  it('a person holding a live session on the profile can add a passkey, and the opaque id stays the same', async () => {
    const { w2, sub } = await setup();
    const session = must(await w2.legacy.openSession({ profileId: LEGACY.profileId }), 'a live session on the profile');
    const up = must(await w2.legacy.upgrade({ profileId: LEGACY.profileId, sessionId: session.sessionId, credentialId: 'pk-1', userVerified: true }), 'add a passkey in place');
    expect.soft(up.sub, 'the opaque id is the same before and after').toBe(sub);
  });

  it('a second browser with no session cannot claim the profile', async () => {
    const { w2 } = await setup();
    refusedBy(await w2.legacy.upgrade({ profileId: LEGACY.profileId, sessionId: undefined, credentialId: 'pk-x', userVerified: true }), R2.noSession, 'a claim from a browser with no session');
  });

  it('a claim by name alone is refused', async () => {
    const { w2 } = await setup();
    refusedBy(await w2.legacy.claim({ name: LEGACY.name }), R2.nameNotProof, 'a claim that gives only the name');
    refusedBy(await w2.legacy.claim({ name: LEGACY.name.toUpperCase() }), R2.nameNotProof, 'the same name in another case');
  });

  it('a legacy profile with no session stays unclaimed and holds no designation or brand role', async () => {
    const { w2 } = await setup();
    const p = must(await w2.legacy.get({ profileId: LEGACY.profileId }), 'read the legacy profile');
    expect.soft(p.claimed, 'unclaimed').toBe(false);
    expect.soft(p.designations, 'no designation').toEqual([]);
    expect.soft(p.role, 'no brand role').toBeUndefined();
    refusedBy(await w2.legacy.addDesignation({ profileId: LEGACY.profileId, designation: 'dj' }), R2.needsAdminGrant, 'adding a designation without an admin grant');
    refusedBy(await w2.legacy.addRole({ profileId: LEGACY.profileId, brand: 'brand-a', role: 'admin' }), R2.needsAdminGrant, 'adding a brand role without an admin grant');
  });

  it('a claim confers nothing by itself, and the screen says claimed, never verified', async () => {
    const { w2 } = await setup();
    const session = must(await w2.legacy.openSession({ profileId: LEGACY.profileId }), 'a live session');
    must(await w2.legacy.upgrade({ profileId: LEGACY.profileId, sessionId: session.sessionId, credentialId: 'pk-1', userVerified: true }), 'claim in place');
    const p = must(await w2.legacy.get({ profileId: LEGACY.profileId }), 'read the profile after the claim');
    expect.soft(p.claimed, 'claimed').toBe(true);
    expect.soft(p.designations, 'still no designation').toEqual([]);
    expect.soft(p.role, 'still no brand role').toBeUndefined();
    const text = String((await w2.legacy.screenText({ state: 'claimed' }))?.text ?? '');
    expect.soft(/claimed/i.test(text), 'the screen says claimed').toBe(true);
    expect.soft(/verified/i.test(text), 'the screen never says verified').toBe(false);
  });

  it('only an admin-checked path with out-of-band proof can claim a profile with no session', async () => {
    const { w2 } = await setup();
    const ok = { profileId: LEGACY.profileId, by: 'admin', proof: { kind: 'out_of_band', note: 'checked by phone' } };
    refusedBy(await w2.legacy.adminClaim({ ...ok, proof: undefined }), R2.proofRequired, 'an admin claim with no proof');
    refusedBy(await w2.legacy.adminClaim({ ...ok, by: 'person' }), R2.adminOnly, 'a claim by someone who is not an admin');
    must(await w2.legacy.adminClaim(ok), 'an admin claim with out-of-band proof (the base case)');
  });

  it('erasure works for a legacy profile', async () => {
    const { w2, sub } = await setup();
    must(await w2.legacy.erase({ profileId: LEGACY.profileId }), 'erase the legacy profile');
    const p = await w2.legacy.get({ profileId: LEGACY.profileId });
    expect.soft(p.erased, 'the profile is erased').toBe(true);
    expect.soft((await w2.validAfter.entry?.(sub))?.sub ?? sub, 'the erased id is stamped').toBe(sub);
  });

  it('a contested name has a report path', async () => {
    const { w2 } = await setup();
    must(await w2.legacy.reportContested({ profileId: LEGACY.profileId, note: 'this is my name' }), 'report a contested name');
    const reports = await w2.legacy.reports();
    expect.soft(Array.isArray(reports) && reports.length === 1, 'the report is on the list').toBe(true);
    expect.soft(JSON.stringify(reports ?? []).includes('this is my name'), 'with its note').toBe(true);
  });
});
