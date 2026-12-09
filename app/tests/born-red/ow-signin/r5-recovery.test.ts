/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, makeWorld, must, refusedBy, num } from './harness';
import { R } from './rule-ids';

const OWNER = { id: 'owner-1', brand: 'brand-a', role: 'admin' as const, addresses: ['o1@mail.test', 'o2@mail.test'], passkeys: ['pk-1', 'pk-2'] };
const PLAIN = { id: 'plain-1', brand: 'brand-a', role: 'read_only' as const, addresses: ['p@mail.test'], passkeys: ['pk-3'] };
const setup = async (acct = PLAIN) => {
  const w = makeWorld();
  must(await w.svc.accounts.create(acct), 'create the account');
  return w;
};
const lastLink = (outbox: any[], to: string) => [...outbox].reverse().find((m) => m.to === to && m.kind === 'recovery_link');

redDescribe('R5 recovery (OW sign-in service)', () => {
  it('a recovery link works once within 15 minutes (the base case)', async () => {
    const { svc, outbox, clock } = await setup();
    must(await svc.recovery.requestLink({ address: 'p@mail.test' }), 'request the link');
    const link = lastLink(outbox, 'p@mail.test');
    expect(link, 'a recovery link was sent to the address').toBeDefined();
    clock.advance(14 * 60);
    must(await svc.recovery.useLink({ token: link?.secret }), 'use the link at 14 minutes');
  });

  it('a recovery link is single use', async () => {
    const { svc, outbox } = await setup();
    must(await svc.recovery.requestLink({ address: 'p@mail.test' }), 'request the link');
    const token = lastLink(outbox, 'p@mail.test')?.secret;
    must(await svc.recovery.useLink({ token }), 'the first use');
    refusedBy(await svc.recovery.useLink({ token }), R.linkUsed, 'the same link a second time');
  });

  it('a recovery link expires after 15 minutes', async () => {
    const { svc, outbox, clock } = await setup();
    const asked = must(await svc.recovery.requestLink({ address: 'p@mail.test' }), 'request the link');
    expect.soft(num(asked.expiresInSeconds), 'the link lifetime in seconds').toBeLessThanOrEqual(900);
    const token = lastLink(outbox, 'p@mail.test')?.secret;
    clock.advance(16 * 60);
    refusedBy(await svc.recovery.useLink({ token }), R.linkExpired, 'a link used at 16 minutes');
  });

  it('an unused backup code still works months later, and only once', async () => {
    const { svc, clock } = await setup();
    const set = must(await svc.backupCodes.create({ sub: PLAIN.id }), 'create a set of backup codes');
    clock.advance(60 * 60 * 24 * 180);
    must(await svc.backupCodes.use({ sub: PLAIN.id, code: set.codes?.[0] }), 'use a code after 180 days');
    refusedBy(await svc.backupCodes.use({ sub: PLAIN.id, code: set.codes?.[0] }), R.backupUsed, 'the same code again');
  });

  it('making a new set of backup codes revokes every older code', async () => {
    const { svc } = await setup();
    const a = must(await svc.backupCodes.create({ sub: PLAIN.id }), 'the first set');
    const b = must(await svc.backupCodes.create({ sub: PLAIN.id }), 'the second set');
    refusedBy(await svc.backupCodes.use({ sub: PLAIN.id, code: a.codes?.[0] }), R.codeRevoked, 'a code from the older set');
    must(await svc.backupCodes.use({ sub: PLAIN.id, code: b.codes?.[0] }), 'a code from the new set');
  });

  it('a backup code carries at least 80 bits and is stored under a salted hash', async () => {
    const { svc } = await setup();
    const set = must(await svc.backupCodes.create({ sub: PLAIN.id }), 'create a set of backup codes');
    const d = await svc.backupCodes.describe();
    const bits = num(d?.bitsPerCode);
    expect.soft(bits, 'bits of randomness per backup code').toBeGreaterThanOrEqual(80);
    expect.soft(d?.hash?.salted, `backup codes are stored under a salted hash (${JSON.stringify(d?.hash ?? null)})`).toBe(true);
    expect.soft(new Set(set.codes ?? []).size, 'every code in a set is different').toBe((set.codes ?? [null]).length);
  });

  it('recovery links and backup codes are stored hashed, never as the value sent', async () => {
    const { svc, outbox } = await setup();
    must(await svc.recovery.requestLink({ address: 'p@mail.test' }), 'request the link');
    const set = must(await svc.backupCodes.create({ sub: PLAIN.id }), 'create backup codes');
    const stored = JSON.stringify(await svc.debug.dumpStore());
    const secrets = [lastLink(outbox, 'p@mail.test')?.secret, ...(set.codes ?? [])].filter(Boolean);
    expect.soft(secrets.length, 'there were secrets to look for').toBeGreaterThan(0);
    for (const s of secrets) expect.soft(stored.includes(s), 'the stored rows never contain a link or code value').toBe(false);
  });

  it('failed backup-code tries spend the sign-in failure limit', async () => {
    const { svc } = await setup();
    const set = must(await svc.backupCodes.create({ sub: PLAIN.id }), 'create backup codes');
    const limit = num(await svc.limits.failedAttempts);
    expect.soft(Number.isInteger(limit) && limit > 0, 'the failure limit is a positive whole number').toBe(true);
    for (let i = 0; i < (Number.isInteger(limit) ? limit : 0); i += 1) await svc.backupCodes.use({ sub: PLAIN.id, code: 'wrong-code' });
    refusedBy(await svc.backupCodes.use({ sub: PLAIN.id, code: set.codes?.[0] }), R.limit, 'a correct code after the limit is spent');
  });

  it('recovering an owner or admin account waits a set delay and notifies every address and passkey', async () => {
    const { svc, outbox, notices, clock } = await setup(OWNER as any);
    const delay = num(await svc.recovery.delaySeconds);
    expect.soft(delay > 0, 'the owner recovery delay is a positive number of seconds').toBe(true);
    const started = must(await svc.recovery.start({ address: 'o1@mail.test' }), 'start an owner recovery');
    expect.soft(started.status, 'the owner recovery is waiting').toBe('waiting');
    const told = new Set([...outbox.map((m) => `address:${m.to}`), ...notices.map((n) => `${n.kind}:${n.target}`)]);
    for (const t of ['address:o1@mail.test', 'address:o2@mail.test', 'passkey:pk-1', 'passkey:pk-2']) expect.soft(told.has(t), `notice sent to ${t}`).toBe(true);
    refusedBy(await svc.recovery.complete({ sub: OWNER.id, secret: started.secret }), R.delay, 'finishing before the delay');
    clock.advance(Number.isFinite(delay) ? delay : 0);
    must(await svc.recovery.complete({ sub: OWNER.id, secret: started.secret }), 'finishing after the delay');
  });

  it('using a backup code on an owner account triggers the same delay and notices', async () => {
    const { svc, notices } = await setup(OWNER as any);
    const set = must(await svc.backupCodes.create({ sub: OWNER.id }), 'create backup codes');
    const r = must(await svc.backupCodes.use({ sub: OWNER.id, code: set.codes?.[0] }), 'use a code on the owner account');
    expect.soft(r.status, 'the owner is waiting, not signed in').toBe('waiting');
    expect.soft(notices.length, 'passkeys and addresses were notified').toBeGreaterThanOrEqual(2);
  });

  it('a recovery request reads the same for a known and an unknown address', async () => {
    const { svc, sleeps } = await setup();
    const known = await svc.recovery.requestLink({ address: 'p@mail.test' });
    const knownSleep = sleeps.splice(0).reduce((a, b) => a + b, 0);
    const unknown = await svc.recovery.requestLink({ address: 'nobody@mail.test' });
    const unknownSleep = sleeps.splice(0).reduce((a, b) => a + b, 0);
    expect.soft(known, 'the known address is answered').toMatchObject({ ok: true });
    expect.soft(JSON.stringify(unknown), 'the unknown address gets the same status and body shape').toBe(JSON.stringify(known));
    expect.soft(unknownSleep, 'the same simulated wait for both').toBe(knownSleep);
    expect.soft(known.rule, 'not a refusal for either').toBeUndefined();
  });
});
