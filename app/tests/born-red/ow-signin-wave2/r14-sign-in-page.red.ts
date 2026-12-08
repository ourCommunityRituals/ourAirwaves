/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy } from './harness';
import { R2 } from './rule-ids';

const ORIGIN = 'https://identity.ow.test';

/**
 * Every address the sign-in page would make the browser fetch (or navigate to on
 * its own), resolved against the identity origin: attributes that load things
 * (script, link, img, iframe, embed, source, video, audio, object, form actions,
 * srcset, poster), meta refresh, and @import or url() in style blocks and style
 * attributes. Plain <a href> links are navigations the person chooses, not requests.
 */
const LOADING_ATTRS: Record<string, string[]> = {
  script: ['src'], link: ['href'], img: ['src', 'srcset'], iframe: ['src'], embed: ['src'],
  source: ['src', 'srcset'], video: ['src', 'poster'], audio: ['src'], track: ['src'],
  object: ['data'], input: ['src', 'formaction'], form: ['action'], button: ['formaction'], a: ['ping'],
};
const attrValue = (attrs: string, name: string): string | undefined => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
};
const cssRefs = (css: string): string[] => [
  ...[...css.matchAll(/@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)')/gi)].map((m) => (m[1] ?? m[2])!),
  ...[...css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi)].map((m) => (m[1] ?? m[2] ?? m[3])!),
];
export function outsideRequests(html: string, origin: string): string[] {
  const refs: string[] = [];
  for (const m of html.matchAll(/<([a-z][a-z0-9-]*)\b([^>]*)>/gi)) {
    const tag = m[1]!.toLowerCase();
    const attrs = m[2] ?? '';
    for (const name of LOADING_ATTRS[tag] ?? []) {
      const v = attrValue(attrs, name);
      if (v === undefined) continue;
      if (name === 'srcset') refs.push(...v.split(',').map((p) => p.trim().split(/\s+/)[0]!).filter(Boolean));
      else refs.push(v);
    }
    const style = attrValue(attrs, 'style');
    if (style) refs.push(...cssRefs(style));
    if (tag === 'meta' && /http-equiv\s*=\s*["']?refresh/i.test(attrs)) {
      const target = /url\s*=\s*([^"';]+)/i.exec(attrValue(attrs, 'content') ?? '');
      if (target) refs.push(target[1]!.trim());
    }
  }
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) refs.push(...cssRefs(m[1] ?? ''));
  return refs.filter((r) => {
    try {
      const u = new URL(r, origin);
      return u.protocol !== 'data:' && u.protocol !== 'about:' && u.origin !== origin;
    } catch {
      return true; // an address that cannot be read is not allowed either
    }
  });
}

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

  it('the sign-in page makes no request to another origin: scripts, styles, images, frames, forms, srcset, meta refresh, @import and url()', async () => {
    const { w2 } = world2();
    // The scanner is checked first, so a scanner that finds nothing cannot pass the page.
    const hostile = [
      '<script src="https://cdn.test/a.js"></script>', '<link rel="stylesheet" href="//cdn.test/a.css">',
      '<img src="https://img.test/a.png">', '<iframe src="https://frame.test/"></iframe>',
      '<form action="https://form.test/post"></form>', '<style>@import "https://css.test/a.css"; .x{background:url(https://css.test/b.png)}</style>',
      `<div style="background:url('https://css.test/c.png')"></div>`, '<img srcset="https://img.test/1x.png 1x, /local.png 2x">',
      '<meta http-equiv="refresh" content="0; url=https://meta.test/">',
    ].join('\n');
    expect(outsideRequests(hostile, ORIGIN), 'the scanner finds every kind of outside request').toHaveLength(10);
    const benign = `<a href="https://elsewhere.test/policy">p</a><img src="/logo.png"><script src="/app.js"></script><link href="${ORIGIN}/ui.css"><img src="data:image/png;base64,AAAA">`;
    expect(outsideRequests(benign, ORIGIN), 'a chosen link, same-origin loads and a data: image are not flagged').toEqual([]);
    const page = must(await w2.web.signInPageHtml(), 'serve the sign-in page');
    expect.soft(typeof page.html, 'the page is served as text').toBe('string');
    expect.soft(outsideRequests(String(page.html ?? 'unreadable'), ORIGIN), 'no request to another origin from the sign-in page').toEqual([]);
  });

  it('staff do not sign in here: there is no staff login on the identity origin', async () => {
    const { w2 } = world2();
    must(await w2.page.handle({ url: `${ORIGIN}/sign-in` }), 'the public sign-in page (the base case)');
    for (const path of ['/staff', '/staff/login', '/super-admin', '/admin/staff']) {
      refusedBy(await w2.page.handle({ url: `${ORIGIN}${path}` }), R2.noStaffLogin, `${path} on the identity origin`);
    }
  });
});
