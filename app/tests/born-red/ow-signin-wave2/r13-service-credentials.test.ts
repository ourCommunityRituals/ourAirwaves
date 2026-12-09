/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy } from './harness';
import { R2 } from './rule-ids';

const E11 = 'E11';
const E12 = 'E12';
const use = (w2: any, id: string, secret: string, edge = E11) => w2.serviceCredentials.use({ id, secret, edge });

redDescribe('R13 service credentials between apps (OW sign-in)', () => {
  it('a credential works on its own edge and is refused on another edge', async () => {
    const { w2 } = world2();
    const c = must(await w2.serviceCredentials.create({ edge: E11 }), 'create a credential for E11');
    must(await use(w2, c.id, c.secret, E11), 'use it on its own edge (the base case)');
    refusedBy(await use(w2, c.id, c.secret, E12), R2.scope, 'use it on another edge');
  });

  it('an old credential works during a scheduled overlap and fails after it; never more than two are live', async () => {
    const { w2, clock } = world2();
    const old = must(await w2.serviceCredentials.create({ edge: E11 }), 'the first credential');
    const next = must(await w2.serviceCredentials.rotate({ edge: E11, scheduled: true, overlapSeconds: 3600 }), 'a scheduled rotation');
    must(await use(w2, old.id, old.secret), 'the old credential during the overlap');
    must(await use(w2, next.id, next.secret), 'the new credential during the overlap');
    expect.soft((await w2.serviceCredentials.list({ edge: E11 }))?.live?.length, 'two live during the overlap').toBe(2);
    refusedBy(await w2.serviceCredentials.rotate({ edge: E11, scheduled: true, overlapSeconds: 3600 }), R2.twoLive, 'a third while two are live');
    clock.advance(3601);
    refusedBy(await use(w2, old.id, old.secret), R2.expired, 'the old credential after the overlap');
    must(await use(w2, next.id, next.secret), 'the new credential after the overlap');
    expect.soft((await w2.serviceCredentials.list({ edge: E11 }))?.live?.length, 'one live after the overlap').toBe(1);
  });

  it('a credential revoked as suspected-leaked is refused on the next request, with no overlap', async () => {
    const { w2 } = world2();
    const old = must(await w2.serviceCredentials.create({ edge: E11 }), 'the first credential');
    const next = must(await w2.serviceCredentials.rotate({ edge: E11, scheduled: true, overlapSeconds: 3600 }), 'a scheduled rotation');
    must(await use(w2, old.id, old.secret), 'the old credential before the revoke (the base case)');
    must(await w2.serviceCredentials.revoke({ id: old.id, edge: E11, reason: 'suspected_leak' }), 'revoke it as suspected-leaked');
    refusedBy(await use(w2, old.id, old.secret), R2.revoked, 'the revoked credential, inside what was the overlap');
    must(await use(w2, next.id, next.secret), 'the replacement still works');
  });

  it('each use is audited by credential id, and the secret is never written down', async () => {
    const { svc, w2 } = world2();
    const c = must(await w2.serviceCredentials.create({ edge: E11 }), 'create a credential');
    must(await use(w2, c.id, c.secret), 'use it');
    const rows = await w2.serviceCredentials.audit();
    expect.soft(Array.isArray(rows) && rows.length > 0, 'the use wrote an audit row').toBe(true);
    const last = Array.isArray(rows) ? rows[rows.length - 1] : {};
    expect.soft(last?.credentialId, 'the row names the credential id').toBe(c.id);
    const everything = JSON.stringify([rows, await svc.debug.dumpStore(), await w2.debug.dumpStore()]);
    expect.soft(everything.includes(String(c.secret)), 'the secret is in no row, audit or store').toBe(false);
  });

  it('secrets live in the secret store only and are compared in constant time', async () => {
    const { w2 } = world2();
    const d = must(await w2.serviceCredentials.describe(), 'describe the credential handling');
    expect.soft(d.store, 'stored in the secret store only').toBe('secret_store');
    expect.soft(d.compare, 'compared in constant time').toBe('constant_time');
    const c = must(await w2.serviceCredentials.create({ edge: E11 }), 'create a credential');
    const shorter = await use(w2, c.id, String(c.secret).slice(0, 5));
    const longer = await use(w2, c.id, `${c.secret}extra`);
    refusedBy(shorter, R2.badCredential, 'a secret of the wrong length (shorter)');
    refusedBy(longer, R2.badCredential, 'a secret of the wrong length (longer)');
    expect.soft(JSON.stringify(shorter), 'the two refusals read the same').toBe(JSON.stringify(longer));
    expect(c).toBeDefined();
  });
});
