/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy, ACCOUNT } from './harness';
import { R2 } from './rule-ids';

const setup = async () => {
  const w = world2();
  must(await w.svc.accounts.create({ ...ACCOUNT, addresses: ['a@mail.test'] }), 'create the account');
  const sub = (await w.svc.accounts.create({ id: ACCOUNT.id })).sub;
  return { ...w, sub };
};

redDescribe('R11 passkey settings (OW sign-in)', () => {
  it('a passkey registration without user verification is refused', async () => {
    const { w2, sub } = await setup();
    must(await w2.passkeys.register({ sub, credentialId: 'pk-ok', userVerified: true, attestation: 'none' }), 'a registration with user verification (the base case)');
    refusedBy(await w2.passkeys.register({ sub, credentialId: 'pk-bad', userVerified: false, attestation: 'none' }), R2.userVerification, 'a registration without user verification');
  });

  it('registration options require user verification and ask for no attestation', async () => {
    const { w2, sub } = await setup();
    const o = must(await w2.passkeys.options({ sub }), 'the registration options');
    expect.soft(o.userVerification, 'user verification is required').toBe('required');
    expect.soft(o.attestation, 'no attestation is requested').toBe('none');
  });

  it('attestation is refused, and none is stored', async () => {
    const { w2, sub } = await setup();
    refusedBy(await w2.passkeys.register({ sub, credentialId: 'pk-att', userVerified: true, attestation: 'direct' }), R2.attestation, 'a registration that sends attestation');
    must(await w2.passkeys.register({ sub, credentialId: 'pk-1', userVerified: true, attestation: 'none' }), 'a registration without attestation');
    const rows = (await w2.debug.dumpStore())?.passkeys;
    expect.soft(Array.isArray(rows) && rows.length > 0, 'the passkey was stored').toBe(true);
    expect.soft(JSON.stringify(rows ?? [{}]).toLowerCase().includes('attestation'), 'no attestation data in the stored row').toBe(false);
  });

  it('a second passkey is encouraged, and one is enough to sign in', async () => {
    const { w2, sub } = await setup();
    must(await w2.passkeys.register({ sub, credentialId: 'pk-1', userVerified: true, attestation: 'none' }), 'the first passkey');
    const one = must(await w2.passkeys.status({ sub }), 'status with one passkey');
    expect.soft(one.count, 'one passkey').toBe(1);
    expect.soft(one.encourageSecond, 'a second passkey is encouraged').toBe(true);
    expect.soft(one.blocksSignIn, 'one passkey does not block sign-in').toBe(false);
    must(await w2.passkeys.register({ sub, credentialId: 'pk-2', userVerified: true, attestation: 'none' }), 'the second passkey');
    expect.soft((await w2.passkeys.status({ sub })).encourageSecond, 'no nudge once there are two').toBe(false);
  });

  it('there is no SMS path: recovery offers email only and refuses an SMS request', async () => {
    const { svc, w2 } = await setup();
    const channels = await w2.recovery.channels();
    expect.soft(Array.isArray(channels), 'the recovery channels are listed').toBe(true);
    expect.soft(JSON.stringify(channels ?? ['sms']).toLowerCase().includes('sms'), 'SMS is not among them').toBe(false);
    must(await svc.recovery.requestLink({ address: 'a@mail.test', channel: 'email' }), 'a recovery link by email (the base case)');
    refusedBy(await svc.recovery.requestLink({ address: 'a@mail.test', channel: 'sms' }), R2.noSms, 'a recovery link by SMS');
    expect(svc).toBeDefined();
  });
});
