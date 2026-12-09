/* eslint-disable @typescript-eslint/no-explicit-any */
// Jon's threat pass (9 Dec), items 10, 7, 8 and 12, each pinned by the test named here.
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy, ACCOUNT, signedIn } from './harness';
import { createIdentityService } from './under-test';

const GOOD = { kind: 'passkey', proof: 'valid' };
const BAD = { kind: 'passkey', proof: 'nope' };
const MEMBER = { id: 'member-7', brand: 'brand-a', role: 'read_only' as const, addresses: ['m7@mail.test'] };
const BOSS = { id: 'boss-7', memberships: [{ brand: 'brand-a', role: 'admin' }, { brand: 'brand-b', role: 'read_only' }], addresses: ['b7@mail.test'] };
const ACCOUNT_CAP = 20;
const fail = (svc: any, accountId: string, i: number) => svc.signIn.attempt({ accountId, address: `10.${Math.floor(i / 250)}.${i % 250}.9`, credential: BAD });
const good = (svc: any, accountId: string, i = 9999) => svc.signIn.attempt({ accountId, address: `10.200.${i % 250}.9`, credential: GOOD });

redDescribe('P2a threat fixes (OW sign-in)', () => {
  // ---- 10: failures count per account across buckets, with a growing wait ----
  it('item 10: failures spread across address buckets still lock the account, and the wait grows', async () => {
    const w = world2();
    must(await w.svc.accounts.create(MEMBER), 'create the account');
    for (let i = 0; i < ACCOUNT_CAP; i++) await fail(w.svc, MEMBER.id, i);
    refusedBy(await good(w.svc, MEMBER.id), 'r6.limit', 'a correct credential from a fresh bucket once the account cap is spent');
    w.clock.advance(61);
    must(await good(w.svc, MEMBER.id), 'the first lock is a minute long (the base case)');
    await fail(w.svc, MEMBER.id, 500);
    w.clock.advance(61);
    refusedBy(await good(w.svc, MEMBER.id, 1), 'r6.limit', 'the second lock is longer than a minute');
    w.clock.advance(60);
    must(await good(w.svc, MEMBER.id, 2), 'and ends after two');
  });

  it('item 10: backup-code failures count toward the account cap, and a locked account refuses backup codes too', async () => {
    const w = world2();
    const acct = must(await w.svc.accounts.create(MEMBER), 'create the account');
    const set = must(await w.svc.backupCodes.create({ sub: acct.sub }), 'make backup codes');
    for (let i = 0; i < ACCOUNT_CAP - 1; i++) await fail(w.svc, MEMBER.id, i);
    refusedBy(await w.svc.backupCodes.use({ sub: acct.sub, code: 'wrong' }), 'r6.bad_credential', 'the twentieth failure, by a wrong backup code');
    refusedBy(await w.svc.backupCodes.use({ sub: acct.sub, code: set.codes[0] }), 'r6.limit', 'a right backup code once the cap is spent');
  });

  it('item 10: the cap also holds when the store of limits is down (fails closed)', async () => {
    const w = world2();
    must(await w.svc.accounts.create(MEMBER), 'create the account');
    w.limitStore.down = true;
    refusedBy(await good(w.svc, MEMBER.id), 'r6.store_down', 'a correct credential with the limit store down');
  });

  // ---- 7: refresh families have lifetimes and idle families go ----
  it('item 7: a refresh family dies at the idle and absolute limits, shorter for admins', async () => {
    const w = world2();
    must(await w.svc.accounts.create(MEMBER), 'create a member');
    const t = await signedIn(w.svc, MEMBER as any);
    w.clock.advance(29 * 60);
    const r1 = must(await w.svc.refresh({ refreshToken: t.refreshToken }), 'a refresh inside the idle limit (the base case)');
    w.clock.advance(31 * 60);
    refusedBy(await w.svc.refresh({ refreshToken: r1.refreshToken }), 'r1.family_idle', 'a refresh after 31 idle minutes');

    const w2 = world2();
    must(await w2.svc.accounts.create(MEMBER), 'create a member again');
    let t2: any = await signedIn(w2.svc, MEMBER as any);
    for (let s = 0; s < 12 * 3600 - 540; s += 540) {
      w2.clock.advance(540);
      t2 = must(await w2.svc.refresh({ refreshToken: t2.refreshToken }), 'keep refreshing every nine minutes');
    }
    w2.clock.advance(600);
    refusedBy(await w2.svc.refresh({ refreshToken: t2.refreshToken }), 'r1.family_expired', 'a busy family past 12 hours');

    const w3 = world2();
    must(await w3.svc.accounts.createMulti(BOSS), 'create an admin');
    const adm = must(await w3.svc.brand.signIn({ accountId: BOSS.id, brand: 'brand-a' }), 'sign the admin in');
    w3.clock.advance(16 * 60);
    refusedBy(await w3.svc.refresh({ refreshToken: adm.refreshToken }), 'r1.family_idle', 'an admin family idle for 16 minutes');
  });

  it('item 7: idle families are dropped from the store', async () => {
    const w = world2();
    must(await w.svc.accounts.create(MEMBER), 'create a member');
    await signedIn(w.svc, MEMBER as any);
    const before = (await w.svc.debug.dumpStore()).families.length;
    w.clock.advance(31 * 60);
    must(await w.svc.accounts.create({ ...ACCOUNT, addresses: ['a@mail.test'] }), 'create another account');
    await signedIn(w.svc);
    const after = (await w.svc.debug.dumpStore()).families;
    expect.soft(before, 'one family before').toBe(1);
    expect.soft(after.length, 'the idle one is gone, only the new one is left').toBe(1);
  });

  // ---- 1b: the brand sign-in is the same door as start ----
  it('item 1: a brand sign-in with no successful attempt is refused', async () => {
    const w = world2();
    must(await w.svc.accounts.createMulti(BOSS), 'create the admin');
    refusedBy(await w.rawBrandSignIn({ accountId: BOSS.id, brand: 'brand-a' }), 'r3.no_proof', 'a brand sign-in with no proof');
    refusedBy(await w.rawBrandSignIn({ accountId: BOSS.id, brand: 'brand-a', proof: 'made-up' }), 'r3.no_proof', 'a brand sign-in with a made-up proof');
    const tried = must(await w.svc.signIn.attempt({ accountId: BOSS.id, address: 'x', credential: GOOD }), 'a good attempt (the base case)');
    must(await w.rawBrandSignIn({ accountId: BOSS.id, brand: 'brand-a', proof: tried.proof }), 'the brand sign-in with its proof');
    refusedBy(await w.rawBrandSignIn({ accountId: BOSS.id, brand: 'brand-a', proof: tried.proof }), 'r3.no_proof', 'the same proof twice');
  });

  // ---- 8: membership changes ----
  it('item 8: removing or changing a membership ends the old sessions and tokens, and new ones see the new state', async () => {
    const w = world2();
    must(await w.svc.accounts.createMulti(BOSS), 'create the admin');
    const a = must(await w.svc.brand.signIn({ accountId: BOSS.id, brand: 'brand-a' }), 'sign in to brand-a');
    w.clock.advance(1);
    must(await w.svc.brand.membership.change({ sub: a.sub, brand: 'brand-a', role: 'read_only' }), 'change the role in brand-a');
    refusedBy(await w.svc.verify(a.accessToken), 'tc.valid_after', 'the old access token after the role change');
    refusedBy(await w.svc.refresh({ refreshToken: a.refreshToken }), 'r1.valid_after', 'the old refresh token after the role change');
    w.clock.advance(1);
    const again = must(await w.svc.brand.signIn({ accountId: BOSS.id, brand: 'brand-a' }), 'sign in again');
    const payload = JSON.parse(Buffer.from(again.accessToken.split('.')[1], 'base64url').toString());
    expect.soft(payload.role, 'the new token carries the new role').toBe('read_only');
    must(await w.svc.brand.membership.remove({ sub: a.sub, brand: 'brand-b' }), 'remove brand-b');
    refusedBy(await w.svc.brand.signIn({ accountId: BOSS.id, brand: 'brand-b' }), 'r10.not_member', 'sign-in to a removed brand');
    refusedBy(await w.svc.brand.membership.remove({ sub: a.sub, brand: 'brand-z' }), 'r10.not_member', 'removing a membership that is not there');
  });

  it('item 8: a refresh serves the membership as it is now, not the one cached in the family', async () => {
    const w = world2();
    must(await w.svc.accounts.createMulti(BOSS), 'create the admin');
    const a = must(await w.svc.brand.signIn({ accountId: BOSS.id, brand: 'brand-a' }), 'sign in to brand-a');
    // The store changes under the family without a stamp, as another instance's write would.
    await w.svc.debug.setMembership({ sub: a.sub, brand: 'brand-a', role: undefined });
    refusedBy(await w.svc.refresh({ refreshToken: a.refreshToken }), 'r10.not_member', 'a refresh for a membership that is gone');
    const b = must(await w.svc.brand.signIn({ accountId: BOSS.id, brand: 'brand-b' }), 'sign in to brand-b (read_only)');
    await w.svc.debug.setMembership({ sub: b.sub, brand: 'brand-b', role: 'junior_admin' });
    const r = must(await w.svc.refresh({ refreshToken: b.refreshToken }), 'a refresh after the role changed underneath');
    expect.soft(JSON.parse(Buffer.from(r.accessToken.split('.')[1], 'base64url').toString()).role, 'the new token carries the role as it is now').toBe('junior_admin');
  });

  // ---- 12: recovery link requests ----
  it('item 12: a known address costs the caller the same as an unknown one (the mail send is not awaited), and case is normalised', async () => {
    const outbox: any[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const svc = createIdentityService({
      clock: { now: () => 1_000_000 }, sleep: async () => {},
      mailer: { send: async (m: any) => { await gate; outbox.push(m); } },
      notifier: { notify: () => {} },
    });
    must(await svc.accounts.create({ ...MEMBER, addresses: ['M7@Mail.test'] }), 'create the account (stored with capitals)');
    const answered = await Promise.race([svc.recovery.requestLink({ address: '  m7@MAIL.test ' }), new Promise((r) => setTimeout(() => r('timeout'), 200))]);
    expect.soft(answered, 'the answer comes back while the mail send is still waiting').not.toBe('timeout');
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect.soft(outbox.filter((m) => m.kind === 'recovery_link').length, 'the mail went out afterwards, to the account found by the lowercase address').toBe(1);
  });

  it('item 12: link requests are limited per address and per source, and the answer never changes', async () => {
    const w = world2();
    must(await w.svc.accounts.create(MEMBER), 'create the account');
    const first = must(await w.svc.recovery.requestLink({ address: 'm7@mail.test', source: '10.1.1.1' }), 'the first request');
    for (let i = 0; i < 3; i++) await w.svc.recovery.requestLink({ address: 'm7@mail.test', source: '10.1.1.1' });
    const fifth = await w.svc.recovery.requestLink({ address: 'm7@mail.test', source: '10.1.1.1' });
    expect.soft(JSON.stringify(fifth), 'the same answer past the limit').toBe(JSON.stringify(first));
    expect.soft(w.outbox.filter((m) => m.kind === 'recovery_link').length, 'at most 3 mails to one address in the window').toBe(3);
    w.clock.advance(901);
    await w.svc.recovery.requestLink({ address: 'm7@mail.test', source: '10.1.1.1' });
    expect.soft(w.outbox.filter((m) => m.kind === 'recovery_link').length, 'and it opens again after the window').toBe(4);
    for (let i = 0; i < 12; i++) must(await w.svc.accounts.create({ id: `flood-${i}`, brand: 'brand-a', role: 'read_only', addresses: [`f${i}@mail.test`] }), `account ${i}`);
    const w2 = world2();
    for (let i = 0; i < 12; i++) must(await w2.svc.accounts.create({ id: `flood-${i}`, brand: 'brand-a', role: 'read_only', addresses: [`f${i}@mail.test`] }), `account ${i}`);
    for (let i = 0; i < 12; i++) await w2.svc.recovery.requestLink({ address: `f${i}@mail.test`, source: '10.2.2.2' });
    expect.soft(w2.outbox.filter((m) => m.kind === 'recovery_link').length, 'at most 10 mails from one source in the window').toBe(10);
  });
});
