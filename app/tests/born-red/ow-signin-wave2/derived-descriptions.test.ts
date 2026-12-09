/* eslint-disable @typescript-eslint/no-explicit-any */
// Hardening item 1: what the service says about itself is read off the real code, not typed in.
import { it, expect } from 'vitest';
import { same } from '../../../worker/identity/util';
import { redDescribe, world2, must, signedIn } from './harness';

const attrs = (h: string) => h.split(';').map((p) => p.trim());

redDescribe('descriptions come from the real builders (OW sign-in)', () => {
  it('web.describe reports the SameSite of the header the builder really makes, with a written reason', async () => {
    const { svc, w2 } = world2();
    const t = await signedIn(svc);
    const c = must(await w2.web.sessionCookie({ sessionId: t.sessionId }), 'issue the session cookie');
    const real = attrs(String(c.header)).find((x) => /^SameSite=/i.test(x))?.split('=')[1];
    const d = await w2.web.describe();
    expect.soft(d.sameSite, 'describe matches the real header').toBe(real);
    expect.soft(String(d.sameSiteReason ?? '').length > 10, 'the reason is a written sentence, for Strict too').toBe(true);
  });

  it('recovery.channels lists exactly the channels requestLink accepts', async () => {
    const { svc, w2 } = world2();
    const listed: string[] = await w2.recovery.channels();
    for (const ch of listed) {
      const r = await svc.recovery.requestLink({ address: 'x@mail.test', channel: ch });
      expect.soft(r.ok, `listed channel ${ch} is accepted`).toBe(true);
    }
    for (const ch of ['sms', 'push', 'voice', 'whatsapp']) {
      if (listed.includes(ch)) continue;
      const r = await svc.recovery.requestLink({ address: 'x@mail.test', channel: ch });
      expect.soft(r.ok, `unlisted channel ${ch} is refused`).toBe(false);
    }
  });

  it('serviceCredentials.describe is read off a probe: the store holds no raw secret and compare is the shared constant-time function', async () => {
    const { w2 } = world2();
    const d = await w2.serviceCredentials.describe();
    expect.soft(d.store).toBe('secret_store');
    expect.soft(d.compare).toBe('constant_time');
    expect.soft(d.probed, 'the answer says it came from a probe').toBe(true);
  });

  it('the compare does the same work wherever two equal-length strings first differ (counted steps, not time)', () => {
    const a = 'a'.repeat(32);
    const first = { n: 0 };
    const last = { n: 0 };
    expect.soft(same(a, 'b' + 'a'.repeat(31), first)).toBe(false);
    expect.soft(same(a, 'a'.repeat(31) + 'b', last)).toBe(false);
    expect.soft(first.n, 'differing at byte 0 costs the full loop').toBe(32);
    expect.soft(last.n, 'differing at the last byte costs the same').toBe(first.n);
  });

  it('the reason names the SameSite it describes', async () => {
    const { w2 } = world2();
    const d = await w2.web.describe();
    expect.soft(String(d.sameSiteReason).startsWith(d.sameSite), 'the reason starts with the value').toBe(true);
  });
});
