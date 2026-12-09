/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { world2, signedIn, decodePayload, ALLOWED_CLAIMS } from './harness';
import { handle } from './under-test';

/**
 * These run on every CI run, with or without RED_FIRST. They hold today and must
 * keep holding, and the count test makes sure the red suites cannot be skipped
 * or emptied without a failing test saying so.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const redFiles = readdirSync(HERE).filter((f) => f.endsWith('.test.ts') && f !== 'guards.test.ts').sort();

describe('wave 2 guards (always on)', () => {
  it('no public route sets a sign-in cookie', async () => {
    for (const path of ['/api/health', '/api/rails', '/api/actions', '/ui.css']) {
      const res = await handle(new Request(`https://ow.test${path}`), { ASSETS: { fetch: async () => new Response('x') } } as any);
      expect(res.headers.get('set-cookie'), `${path} sets no cookie`).toBeNull();
    }
  });

  it('a decoded token holds only the allowed claims and no email, name, event, count or tier', async () => {
    const { svc } = world2();
    const t = await signedIn(svc);
    expect(Object.keys(decodePayload(t.accessToken)).filter((k) => !ALLOWED_CLAIMS.includes(k)), 'no claim outside the contract').toEqual([]);
  });

  it('the red suites are not silently skipped, emptied or narrowed', () => {
    // Number of test cases per file; a change here is a change to the suite and needs Jon's read.
    const EXPECTED: Record<string, number> = {
      'derived-descriptions.test.ts': 5,
      'p1-threat-fixes.test.ts': 9,
      'p2a-threat-fixes.test.ts': 10,
      'p2b-threat-fixes.test.ts': 6,
      'r10-brand.test.ts': 4,
      'r11-passkeys.test.ts': 5,
      'r12-existing-profiles.test.ts': 8,
      'r12-admin-claim-checked.test.ts': 10,
      'r13-credential-hardening.test.ts': 3,
      'r13-service-credentials.test.ts': 5,
      'r13-source-guard.test.ts': 3,
      'r14-sign-in-page.test.ts': 4,
      'r4-session-cookie.test.ts': 6,
      'r4-session-lifetime.test.ts': 9,
      'r9-token-contents-and-logs.test.ts': 3,
    };
    expect(redFiles, 'the red files present').toEqual(Object.keys(EXPECTED).sort());
    for (const f of redFiles) {
      const src = readFileSync(join(HERE, f), 'utf8');
      const cases = (src.match(/^\s*it\(/gm) ?? []).length;
      expect(cases, `${f}: number of test cases`).toBe(EXPECTED[f]);
      expect(/\b(it|describe|redDescribe)\.(skip|only|todo)\b|\bx(it|describe)\(/.test(src), `${f}: no skip, only or todo`).toBe(false);
      expect(src.includes('redDescribe('), `${f}: gated by the RED_FIRST switch, not removed`).toBe(true);
    }
  });
});
