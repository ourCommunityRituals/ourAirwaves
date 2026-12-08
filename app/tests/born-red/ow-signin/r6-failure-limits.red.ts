/* eslint-disable @typescript-eslint/no-explicit-any */
import { it } from 'vitest';
import { expect } from 'vitest';
import { redDescribe, makeWorld, must, refusedBy, ACCOUNT, atOnce, num } from './harness';
import { R } from './rule-ids';

const BAD = { kind: 'passkey', proof: 'invalid' };
const GOOD = { kind: 'passkey', proof: 'valid' };
const attempt = (svc: any, accountId: string, address: string, credential = BAD) => svc.signIn.attempt({ accountId, address, credential });
const world = async () => {
  const w = makeWorld();
  for (const id of ['acct-a', 'acct-b']) must(await w.svc.accounts.create({ ...ACCOUNT, id, addresses: [`${id}@mail.test`] }), `create ${id}`);
  const limit = num(await w.svc.limits.failedAttempts);
  expect.soft(Number.isInteger(limit) && limit > 0, 'the failure limit is a positive whole number').toBe(true);
  return { ...w, limit: Number.isInteger(limit) && limit > 0 ? limit : 5 };
};

redDescribe('R6 failure limits (OW sign-in service)', () => {
  it('a correct sign-in is accepted before any failure (the base case)', async () => {
    const { svc } = await world();
    must(await attempt(svc, 'acct-a', '203.0.113.5', GOOD as any), 'a correct sign-in');
  });

  it('a burst of failed attempts stops at the limit exactly', async () => {
    const { svc, limit } = await world();
    const results = await atOnce(limit + 10, () => attempt(svc, 'acct-a', '203.0.113.5'));
    expect.soft(results.filter((r: any) => r.rule === R.badCredential).length, `exactly ${limit} failures were let through to be counted`).toBe(limit);
    expect.soft(results.filter((r: any) => r.rule === R.limit).length, 'every attempt past the limit was stopped by the limit').toBe(10);
  });

  it('successful sign-ins do not spend the limit', async () => {
    const { svc, limit } = await world();
    for (let i = 0; i < limit * 3; i++) must(await attempt(svc, 'acct-a', '203.0.113.5', GOOD as any), `successful sign-in ${i + 1}`);
    for (let i = 0; i < limit; i++) refusedBy(await attempt(svc, 'acct-a', '203.0.113.5'), R.badCredential, `failure ${i + 1} after the successes still counts from zero`);
  });

  it('the limit fails closed when its store is down', async () => {
    const { svc, limitStore } = await world();
    limitStore.down = true;
    refusedBy(await attempt(svc, 'acct-a', '203.0.113.5', GOOD as any), R.limiterDown, 'a correct sign-in while the limit store is down');
    refusedBy(await attempt(svc, 'acct-a', '203.0.113.5'), R.limiterDown, 'a failed sign-in while the limit store is down');
  });

  it('IPv6 callers in one /64 share a bucket and another /64 does not', async () => {
    const { svc, limit } = await world();
    for (let i = 0; i < limit; i++) await attempt(svc, 'acct-a', '2001:db8:1:2::1');
    refusedBy(await attempt(svc, 'acct-a', '2001:db8:1:2:ffff:ffff:ffff:ffff'), R.limit, 'another address in the same /64');
    refusedBy(await attempt(svc, 'acct-a', '2001:db8:1:3::1'), R.badCredential, 'an address in another /64 is counted on its own');
  });

  it('the limit is keyed on the account and the address bucket together', async () => {
    const { svc, limit } = await world();
    for (let i = 0; i < limit; i++) await attempt(svc, 'acct-a', '203.0.113.5');
    refusedBy(await attempt(svc, 'acct-a', '203.0.113.5'), R.limit, 'the same account and address after the limit');
    refusedBy(await attempt(svc, 'acct-b', '203.0.113.5'), R.badCredential, 'another account from the same address is counted on its own');
  });
});
