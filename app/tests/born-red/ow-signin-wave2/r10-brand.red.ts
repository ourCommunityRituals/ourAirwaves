/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy, signedIn, decodePayload, ALLOWED_CLAIMS, pkcePair, CLIENT, ACCOUNT } from './harness';
import { R2 } from './rule-ids';

const MULTI = { id: 'multi-1', memberships: [{ brand: 'brand-a', role: 'admin' }, { brand: 'brand-b', role: 'read_only' }], addresses: ['m@mail.test'] };

redDescribe('R10 one brand per token (OW sign-in)', () => {
  it('switching brand gives a new token for that brand, with that brand role, and never a brand list', async () => {
    const { svc, w2 } = world2();
    must(await w2.accounts.createMulti(MULTI), 'create an account in two brands');
    const t = must(await w2.brand.signIn({ accountId: MULTI.id, brand: 'brand-a' }), 'sign in to brand-a');
    const a = decodePayload(t.accessToken);
    expect.soft(a.brand, 'the first token holds brand-a').toBe('brand-a');
    const sw = must(await w2.brand.switch({ sessionId: t.sessionId, brand: 'brand-b' }), 'switch to brand-b');
    const b = decodePayload(sw.accessToken);
    expect.soft(b.brand, 'the new token holds brand-b').toBe('brand-b');
    expect.soft(b.role, 'with the role the person has in brand-b').toBe('read_only');
    expect.soft(b.jti, 'it is a new token').not.toBe(a.jti);
    for (const claims of [a, b]) {
      expect.soft(Array.isArray(claims.brand), 'brand is one string, never a list').toBe(false);
      expect.soft(Object.keys(claims).filter((k) => !ALLOWED_CLAIMS.includes(k)), 'no claim outside the contract').toEqual([]);
    }
    expect(svc).toBeDefined();
  });

  it('a brand the person does not belong to is refused', async () => {
    const { w2 } = world2();
    must(await w2.accounts.createMulti(MULTI), 'create an account in two brands');
    const t = must(await w2.brand.signIn({ accountId: MULTI.id, brand: 'brand-a' }), 'sign in to brand-a');
    must(await w2.brand.switch({ sessionId: t.sessionId, brand: 'brand-b' }), 'a brand the person belongs to (the base case)');
    refusedBy(await w2.brand.switch({ sessionId: t.sessionId, brand: 'brand-c' }), R2.notMember, 'a brand the person is not in');
  });

  it('the client cannot choose the brand: a brand sent with the sign-in start is refused', async () => {
    const { svc } = world2();
    must(await svc.accounts.create({ ...ACCOUNT, addresses: ['a@mail.test'] }), 'create the account');
    const { challenge } = pkcePair();
    const args = { responseType: 'code', clientId: CLIENT.id, redirectUri: CLIENT.redirect, state: 's', nonce: 'n', codeChallenge: challenge, codeChallengeMethod: 'S256', accountId: ACCOUNT.id };
    must(await svc.signIn.start(args), 'the start without a brand (the base case)');
    refusedBy(await svc.signIn.start({ ...args, brand: 'brand-b' }), R2.clientBrand, 'a start that names a brand');
  });

  it('an app refuses a brand A token on a brand B request, on every by-id route and by host', async () => {
    const { w2 } = world2();
    must(await w2.accounts.createMulti(MULTI), 'create an account in two brands');
    const t = must(await w2.brand.signIn({ accountId: MULTI.id, brand: 'brand-a' }), 'sign in to brand-a');
    const routes = await w2.brand.byIdRoutes();
    expect.soft(Array.isArray(routes) && routes.length > 0, 'the by-id routes are listed').toBe(true);
    for (const route of Array.isArray(routes) ? routes : ['(no routes listed)']) {
      must(await w2.brand.checkRequest({ token: t.accessToken, route, requestBrand: 'brand-a' }), `${route}: brand-a request (base case)`);
      refusedBy(await w2.brand.checkRequest({ token: t.accessToken, route, requestBrand: 'brand-b' }), 'tc.brand', `${route}: brand-b request`);
    }
    must(await w2.brand.checkRequest({ token: t.accessToken, host: 'brand-a.ow.test' }), 'a brand-a host (base case)');
    refusedBy(await w2.brand.checkRequest({ token: t.accessToken, host: 'brand-b.ow.test' }), R2.brandHost, 'a brand-b host');
  });
});
