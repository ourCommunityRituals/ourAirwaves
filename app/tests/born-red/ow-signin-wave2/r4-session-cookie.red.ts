/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy, signedIn } from './harness';
import { handle } from './under-test';
import { R2 } from './rule-ids';

const attrs = (header: string) => header.split(';').map((p) => p.trim());
const nameValue = (header: string) => {
  const [first = ''] = attrs(header);
  const i = first.indexOf('=');
  return { name: first.slice(0, i), value: first.slice(i + 1) };
};

redDescribe('R4 session cookie (OW sign-in)', () => {
  it('the browser cookie is Secure, HttpOnly, host-only, Path=/, __Host- style, and SameSite with its reason written', async () => {
    const { svc, w2 } = world2();
    const t = await signedIn(svc);
    const c = must(await w2.web.sessionCookie({ sessionId: t.sessionId }), 'issue the session cookie');
    const h = String(c.header ?? '');
    const a = attrs(h);
    expect.soft(nameValue(h).name.startsWith('__Host-'), 'the cookie name starts with __Host-').toBe(true);
    expect.soft(a.includes('Secure'), 'Secure').toBe(true);
    expect.soft(a.includes('HttpOnly'), 'HttpOnly').toBe(true);
    expect.soft(a.includes('Path=/'), 'Path=/').toBe(true);
    expect.soft(a.some((x) => /^Domain=/i.test(x)), 'no Domain attribute (host-only)').toBe(false);
    const same = a.find((x) => /^SameSite=/i.test(x))?.split('=')[1];
    expect.soft(['Strict', 'Lax'], 'SameSite is Strict, or Lax').toContain(same);
    if (same === 'Lax') expect.soft(String((await w2.web.describe())?.sameSiteReason ?? ''), 'Lax needs its reason written').not.toBe('');
  });

  it('the cookie holds an opaque session id only, never the token', async () => {
    const { svc, w2 } = world2();
    const t = await signedIn(svc);
    const c = must(await w2.web.sessionCookie({ sessionId: t.sessionId }), 'issue the session cookie');
    const v = nameValue(String(c.header ?? '')).value;
    expect.soft(v.length, 'the opaque id is at least 22 characters (128 bits)').toBeGreaterThanOrEqual(22);
    expect.soft(v.split('.').length, 'the value is not shaped like a signed token').not.toBe(3);
    expect.soft(v.includes(t.accessToken) || v.includes(t.refreshToken), 'the value is not the access or refresh token').toBe(false);
  });

  it('the sign-in callback never puts a token or session id in a URL', async () => {
    const { svc, w2 } = world2();
    const t = await signedIn(svc);
    const r = must(await w2.web.callbackRedirect({ sessionId: t.sessionId }), 'finish the sign-in callback');
    const loc = String(r.location ?? '');
    expect.soft(loc.length > 0, 'the callback redirects somewhere').toBe(true);
    for (const secret of [t.accessToken, t.refreshToken, t.sessionId]) expect.soft(loc.includes(String(secret)), 'no token or session id in the redirect URL').toBe(false);
  });

  it('the sign-in page keeps nothing in script-readable storage', async () => {
    const { w2 } = world2();
    const page = must(await w2.web.signInPageHtml(), 'serve the sign-in page');
    expect.soft(/localStorage|sessionStorage|indexedDB|document\.cookie/.test(String(page.html ?? 'unreadable')), 'no script-readable storage in the page').toBe(false);
    expect.soft(typeof page.html, 'the page is served as text').toBe('string');
  });

  it('the guard: no public route sets a sign-in cookie (holds today, keep it)', async () => {
    for (const path of ['/api/health', '/api/rails', '/api/actions', '/ui.css']) {
      const res = await handle(new Request(`https://ow.test${path}`), { ASSETS: { fetch: async () => new Response('x') } } as any);
      expect(res.headers.get('set-cookie'), `${path} sets no cookie`).toBeNull();
    }
  });

  it('a returning visitor ose_anon never reaches the admin host', async () => {
    const { svc, w2 } = world2();
    const t = await signedIn(svc);
    const c = must(await w2.web.sessionCookie({ sessionId: t.sessionId }), 'issue the session cookie');
    const session = nameValue(String(c.header ?? '')).name + '=' + nameValue(String(c.header ?? '')).value;
    const base = must(await w2.web.adminRequest({ method: 'GET', cookie: session }), 'an admin request with only the session cookie');
    expect.soft(base.seen?.cookieNames, 'the admin handler saw only the session cookie').toEqual([nameValue(String(c.header ?? '')).name]);
    const withAnon = must(await w2.web.adminRequest({ method: 'GET', cookie: `${session}; ose_anon=abc` }), 'an admin request that also carries ose_anon');
    expect.soft(withAnon.seen?.cookieNames ?? ['ose_anon'], 'ose_anon was never read by the admin host').not.toContain('ose_anon');
  });

  it('every non-read admin request passes the same-origin and JSON-only guard', async () => {
    const { w2 } = world2();
    const ok = { method: 'POST', headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, body: '{}' };
    must(await w2.web.adminRequest(ok), 'a same-origin JSON write (the base case)');
    must(await w2.web.adminRequest({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } }), 'a cross-site read is allowed');
    refusedBy(await w2.web.adminRequest({ ...ok, headers: { ...ok.headers, 'sec-fetch-site': 'cross-site' } }), R2.sameOrigin, 'a cross-site write');
    refusedBy(await w2.web.adminRequest({ ...ok, headers: { 'origin': 'https://elsewhere.test', 'content-type': 'application/json' } }), R2.sameOrigin, 'a write from another origin (older browser)');
    refusedBy(await w2.web.adminRequest({ ...ok, headers: { ...ok.headers, 'content-type': 'text/plain' } }), R2.jsonOnly, 'a write with a body that is not JSON');
  });
});
