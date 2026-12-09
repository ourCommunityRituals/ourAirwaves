/* eslint-disable @typescript-eslint/no-explicit-any */
// Hardening items 4 and 5 (Jon's review of #69): failed credential uses are audited by id; revoke is edge-scoped.
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy } from './harness';
import { R2 } from './rule-ids';

const E11 = 'E11';
const E12 = 'E12';
const use = (w2: any, id: string, secret: string, edge = E11) => w2.serviceCredentials.use({ id, secret, edge });

redDescribe('R13 credential hardening (OW sign-in)', () => {
  it('a failed use of a real credential is audited by its id, with the outcome and rule, and never the secret tried', async () => {
    const { svc, w2 } = world2();
    const c = must(await w2.serviceCredentials.create({ edge: E11 }), 'create a credential');
    const tried = 'definitely-not-the-secret-123';
    refusedBy(await use(w2, c.id, tried), R2.badCredential, 'a wrong secret on a real credential');
    const rows = await w2.serviceCredentials.audit();
    const row = rows.find((x: any) => x.credentialId === c.id && x.outcome === 'refused');
    expect.soft(row, 'the failed use wrote a row by credential id').toBeDefined();
    expect.soft(row?.rule, 'naming the rule').toBe(R2.badCredential);
    expect.soft(JSON.stringify([rows, await svc.debug.dumpStore(), await w2.debug.dumpStore()]).includes(tried), 'the tried secret is written nowhere').toBe(false);
  });

  it('a refused scope and a refused revoked use are audited by id too; an unknown id writes no row; a good use says ok', async () => {
    const { w2 } = world2();
    const c = must(await w2.serviceCredentials.create({ edge: E11 }), 'create a credential');
    must(await use(w2, c.id, c.secret), 'a good use (the base case)');
    refusedBy(await use(w2, c.id, c.secret, E12), R2.scope, 'use on another edge');
    must(await w2.serviceCredentials.revoke({ id: c.id, edge: E11, reason: 'suspected_leak' }), 'revoke');
    refusedBy(await use(w2, c.id, c.secret), R2.revoked, 'use after revoke');
    const before = (await w2.serviceCredentials.audit()).length;
    refusedBy(await use(w2, 'no-such-id', 'x'), R2.badCredential, 'an unknown id');
    const rows = await w2.serviceCredentials.audit();
    expect.soft(rows.length, 'an unknown id has no row to write against').toBe(before);
    const mine = rows.filter((x: any) => x.credentialId === c.id).map((x: any) => `${x.outcome}:${x.rule ?? ''}`);
    expect.soft(mine, 'one row per attempt, in order').toEqual(['ok:', `refused:${R2.scope}`, `refused:${R2.revoked}`]);
  });

  it('revoke is edge-scoped: another edge, or none, cannot revoke a credential', async () => {
    const { w2 } = world2();
    const c = must(await w2.serviceCredentials.create({ edge: E11 }), 'create a credential for E11');
    refusedBy(await w2.serviceCredentials.revoke({ id: c.id, edge: E12 }), R2.scope, 'a revoke from another edge');
    refusedBy(await w2.serviceCredentials.revoke({ id: c.id }), R2.scope, 'a revoke naming no edge');
    must(await use(w2, c.id, c.secret), 'the credential still works after the refused revokes');
    must(await w2.serviceCredentials.revoke({ id: c.id, edge: E11 }), 'a revoke from its own edge (the base case)');
    refusedBy(await use(w2, c.id, c.secret), R2.revoked, 'the credential after its own edge revoked it');
  });
});
