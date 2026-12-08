/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { redDescribe, world2, must, refusedBy, signedIn, decodePayload, ALLOWED_CLAIMS } from './harness';
import { R2 } from './rule-ids';

redDescribe('R9 token contents and logs (OW sign-in)', () => {
  it('the guard: a decoded token holds only the allowed claims and no email, name, event, count or tier (holds today, keep it)', async () => {
    const { svc } = world2();
    const t = await signedIn(svc);
    const claims = decodePayload(t.accessToken);
    expect(Object.keys(claims).filter((k) => !ALLOWED_CLAIMS.includes(k)), 'no claim outside the contract').toEqual([]);
  });

  it('a diagnostic log holds no token, session id or opaque id after a full sign-in, refresh and sign-out', async () => {
    const { svc, w2 } = world2();
    const t = await signedIn(svc);
    must(await svc.refresh({ refreshToken: t.refreshToken }), 'refresh');
    must(await svc.sessions.end({ by: 'person', sessionId: t.sessionId, sub: t.sub }), 'end the session');
    const logs = await w2.logs.diagnostic();
    expect.soft(Array.isArray(logs), 'the diagnostic log can be read as a list').toBe(true);
    const text = JSON.stringify(Array.isArray(logs) ? logs : [null]);
    for (const [what, value] of [['access token', t.accessToken], ['refresh token', t.refreshToken], ['session id', t.sessionId], ['opaque id', t.sub]] as const) {
      expect.soft(text.includes(String(value)), `the diagnostic log never holds the ${what}`).toBe(false);
    }
  });

  it('the audit record holds the opaque id, role and time, and no token or session id', async () => {
    const { svc, w2 } = world2();
    const t = await signedIn(svc);
    const rows = await w2.audit.rows();
    expect.soft(Array.isArray(rows) && rows.length > 0, 'the sign-in wrote an audit row').toBe(true);
    const row = Array.isArray(rows) ? rows[rows.length - 1] : {};
    expect.soft(row?.sub, 'the row holds the opaque id').toBe(t.sub);
    expect.soft(typeof row?.role, 'the row holds the role').toBe('string');
    expect.soft(typeof row?.at, 'the row holds the time').toBe('number');
    const text = JSON.stringify(rows);
    for (const secret of [t.accessToken, t.refreshToken, t.sessionId]) expect.soft(text.includes(String(secret)), 'no token or session id in the audit record').toBe(false);
  });

  it('the audit record is append only: nothing edits or deletes a row', async () => {
    const { svc, w2 } = world2();
    await signedIn(svc);
    const before = JSON.stringify(await w2.audit.rows());
    refusedBy(await w2.audit.update({ index: 0, role: 'read_only' }), R2.appendOnly, 'editing an audit row');
    refusedBy(await w2.audit.delete({ index: 0 }), R2.appendOnly, 'deleting an audit row');
    expect.soft(JSON.stringify(await w2.audit.rows()), 'the rows are unchanged').toBe(before);
  });
});
