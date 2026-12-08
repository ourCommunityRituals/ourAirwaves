/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy } from './harness';
import { R2 } from './rule-ids';

const ORIGIN = 'https://identity.ow.test';

redDescribe('R14 staff and the sign-in page (OW sign-in)', () => {
  it('a request to the identity origin carrying ose_anon is not read', async () => {
    const { w2 } = world2();
    const base = must(await w2.page.handle({ url: `${ORIGIN}/sign-in`, cookie: 'theme=dark' }), 'a sign-in page request without ose_anon (the base case)');
    expect.soft(base.cookiesRead, 'the page read no cookie names it does not need').toEqual([]);
    const r = must(await w2.page.handle({ url: `${ORIGIN}/sign-in`, cookie: 'ose_anon=abc123; theme=dark' }), 'a sign-in page request carrying ose_anon');
    expect.soft(r.cookiesRead ?? ['ose_anon'], 'ose_anon was never read').not.toContain('ose_anon');
    expect.soft(String(r.setCookie ?? ''), 'and never answered, cleared or set').not.toMatch(/ose_anon/);
  });

  it('the sign-in page does not use Oblivious HTTP', async () => {
    const { w2 } = world2();
    const d = must(await w2.page.describe(), 'describe the sign-in page');
    expect.soft(d.usesOhttp, 'the sign-in page does not use Oblivious HTTP').toBe(false);
    const page = must(await w2.web.signInPageHtml(), 'serve the sign-in page');
    expect.soft(/ohttp|oblivious/i.test(String(page.html ?? 'unreadable')), 'the page names no relay or gateway').toBe(false);
  });

  it('the sign-in page loads no script or style from another origin', async () => {
    const { w2 } = world2();
    const page = must(await w2.web.signInPageHtml(), 'serve the sign-in page');
    const html = String(page.html ?? 'unreadable');
    const outside = [...html.matchAll(/<(?:script|link)[^>]+(?:src|href)=["'](https?:\/\/[^"']+)["']/gi)].map((m) => m[1]!).filter((u) => new URL(u).origin !== ORIGIN);
    expect.soft(typeof page.html, 'the page is served as text').toBe('string');
    expect.soft(outside, 'no outside script or style on the sign-in page').toEqual([]);
  });

  it('staff do not sign in here: there is no staff login on the identity origin', async () => {
    const { w2 } = world2();
    must(await w2.page.handle({ url: `${ORIGIN}/sign-in` }), 'the public sign-in page (the base case)');
    for (const path of ['/staff', '/staff/login', '/super-admin', '/admin/staff']) {
      refusedBy(await w2.page.handle({ url: `${ORIGIN}${path}` }), R2.noStaffLogin, `${path} on the identity origin`);
    }
  });
});
