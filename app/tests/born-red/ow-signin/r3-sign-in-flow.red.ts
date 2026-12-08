/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, makeWorld, must, refusedBy, pkcePair, CLIENT, ACCOUNT } from './harness';
import { R } from './rule-ids';

const startArgs = (over: Record<string, unknown> = {}) => {
  const { verifier, challenge } = pkcePair();
  return {
    verifier,
    args: {
      responseType: 'code', clientId: CLIENT.id, redirectUri: CLIENT.redirect, state: 's-1', nonce: 'n-1',
      codeChallenge: challenge, codeChallengeMethod: 'S256', accountId: ACCOUNT.id, ...over,
    },
  };
};
const world = async () => {
  const w = makeWorld();
  must(await w.svc.accounts.create({ ...ACCOUNT, addresses: ['a@mail.test'] }), 'create the account');
  return w;
};

redDescribe('R3 sign-in flow (OW sign-in service)', () => {
  it('the code flow with a PKCE S256 challenge is accepted (the base case)', async () => {
    const { svc } = await world();
    const { args, verifier } = startArgs();
    const s = must(await svc.signIn.start(args), 'start');
    must(await svc.signIn.exchange({ code: s.code, clientId: CLIENT.id, redirectUri: CLIENT.redirect, codeVerifier: verifier, state: 's-1' }), 'exchange');
  });

  it('only the code flow is accepted: the implicit flow is refused', async () => {
    const { svc } = await world();
    must(await svc.signIn.start(startArgs().args), 'base case');
    refusedBy(await svc.signIn.start(startArgs({ responseType: 'token' }).args), R.codeFlowOnly, 'response type token');
    refusedBy(await svc.signIn.start(startArgs({ responseType: 'id_token' }).args), R.codeFlowOnly, 'response type id_token');
  });

  it('a PKCE challenge of type S256 is required: plain and missing are refused', async () => {
    const { svc } = await world();
    must(await svc.signIn.start(startArgs().args), 'base case');
    refusedBy(await svc.signIn.start(startArgs({ codeChallengeMethod: 'plain' }).args), R.pkce, 'challenge method plain');
    refusedBy(await svc.signIn.start(startArgs({ codeChallenge: undefined }).args), R.pkce, 'no challenge');
  });

  it('a wrong PKCE verifier at the exchange is refused', async () => {
    const { svc } = await world();
    const { args } = startArgs();
    const s = must(await svc.signIn.start(args), 'start');
    refusedBy(await svc.signIn.exchange({ code: s.code, clientId: CLIENT.id, redirectUri: CLIENT.redirect, codeVerifier: pkcePair().verifier, state: 's-1' }), R.pkce, 'a verifier that does not match the challenge');
  });

  it('a redirect address must match the registered one exactly', async () => {
    const { svc } = await world();
    must(await svc.signIn.start(startArgs().args), 'the registered redirect is accepted');
    const near = {
      'a longer path (prefix)': `${CLIENT.redirect}/more`,
      'a wildcard': 'https://ow.test/*',
      'another host case': 'https://OW.test/callback',
      'a trailing slash': `${CLIENT.redirect}/`,
      'user info in the address': 'https://user@ow.test/callback',
      'an encoded path': 'https://ow.test/%63allback',
      'another port': 'https://ow.test:8443/callback',
      'another scheme': 'http://ow.test/callback',
      'an added query': `${CLIENT.redirect}?next=/x`,
      'another host': 'https://ow.test.example/callback',
    };
    for (const [name, uri] of Object.entries(near)) {
      refusedBy(await svc.signIn.start(startArgs({ redirectUri: uri }).args), R.redirectExact, `redirect with ${name}`);
    }
  });

  it('a missing or wrong state is refused', async () => {
    const { svc } = await world();
    const a = startArgs();
    must(await svc.signIn.start(a.args), 'base case start');
    refusedBy(await svc.signIn.start(startArgs({ state: undefined }).args), R.state, 'start with no state');
    const b = startArgs();
    const s = must(await svc.signIn.start(b.args), 'start');
    const ex = { code: s.code, clientId: CLIENT.id, redirectUri: CLIENT.redirect, codeVerifier: b.verifier };
    refusedBy(await svc.signIn.exchange({ ...ex, state: 's-OTHER' }), R.state, 'exchange with another state');
  });

  it('a missing nonce is refused at the start, and the exchange echoes the nonce back for the client to check', async () => {
    const { svc } = await world();
    must(await svc.signIn.start(startArgs().args), 'base case start');
    refusedBy(await svc.signIn.start(startArgs({ nonce: undefined }).args), R.nonce, 'start with no nonce');
    const b = startArgs();
    const s = must(await svc.signIn.start(b.args), 'start');
    const ex = must(await svc.signIn.exchange({ code: s.code, clientId: CLIENT.id, redirectUri: CLIENT.redirect, codeVerifier: b.verifier, state: 's-1' }), 'exchange without a nonce');
    expect.soft(ex.nonce, 'the exchange response echoes the nonce given at the start').toBe('n-1');
  });

  it('an authorization code is single use', async () => {
    const { svc } = await world();
    const b = startArgs();
    const s = must(await svc.signIn.start(b.args), 'start');
    const ex = { code: s.code, clientId: CLIENT.id, redirectUri: CLIENT.redirect, codeVerifier: b.verifier, state: 's-1' };
    must(await svc.signIn.exchange(ex), 'the first exchange');
    refusedBy(await svc.signIn.exchange(ex), R.codeUsed, 'the same code a second time');
  });

  it('an authorization code lives 60 seconds at most: usable at 59 seconds, refused at 61', async () => {
    const { svc, clock } = await world();
    const b = startArgs();
    const s = must(await svc.signIn.start(b.args), 'start');
    const ex = { code: s.code, clientId: CLIENT.id, redirectUri: CLIENT.redirect, codeVerifier: b.verifier, state: 's-1' };
    clock.advance(59);
    must(await svc.signIn.exchange(ex), 'a code used after 59 seconds');
    const b2 = startArgs();
    const s2 = must(await svc.signIn.start(b2.args), 'start again');
    clock.advance(61);
    refusedBy(await svc.signIn.exchange({ ...ex, code: s2.code, codeVerifier: b2.verifier }), R.codeExpired, 'a code used after 61 seconds');
  });

  it('an authorization code is bound to its client and its redirect address', async () => {
    const { svc } = await world();
    const b = startArgs();
    const s = must(await svc.signIn.start(b.args), 'start');
    const ex = { code: s.code, clientId: CLIENT.id, redirectUri: CLIENT.redirect, codeVerifier: b.verifier, state: 's-1' };
    refusedBy(await svc.signIn.exchange({ ...ex, clientId: 'client-other' }), R.codeBinding, 'another client');
    refusedBy(await svc.signIn.exchange({ ...ex, redirectUri: 'https://ow.test/other' }), R.codeBinding, 'another redirect');
  });
});
