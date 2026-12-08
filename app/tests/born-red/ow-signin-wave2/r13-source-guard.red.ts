/* eslint-disable @typescript-eslint/no-explicit-any */
import { it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redDescribe } from './harness';

const IDENTITY = join(dirname(fileURLToPath(import.meta.url)), '../../../worker/identity');

/**
 * Lines that compare something named like a secret with == or ===. A credential,
 * secret, token, password or hash must be compared with the constant-time helper.
 */
const SECRETISH = '(?:secret|credential|password|passcode|token|hash|digest|mac|signature)\\w*';
const COMPARES = new RegExp(`\\b${SECRETISH}\\s*(?:===?|!==?)|(?:===?|!==?)\\s*[\\w.\\[\\]()]*${SECRETISH}\\b`, 'i');
// Comparisons that are not about a secret's value: type checks, lengths, and null or literal checks.
const harmless = (l: string) =>
  l
    .replace(/typeof\s+[\w.]+\s*[!=]==?\s*'[a-z]+'/g, '')
    .replace(/[\w.]+\.length\s*[<>!=]=*\s*[\w.]+/g, '')
    .replace(/\s*[!=]==?\s*(?:undefined|null|true|false|''|"")/g, '');
export const violations = (src: string): string[] =>
  src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && COMPARES.test(harmless(l)));

redDescribe('R13 source guard: a credential is never compared with == or === (OW sign-in)', () => {
  it('the service credentials module exists in the identity worker', () => {
    expect(existsSync(join(IDENTITY, 'service-credentials.ts')), 'worker/identity/service-credentials.ts exists').toBe(true);
  });

  it('the scanner catches a comparison of a secret with === and ignores the constant-time helper', () => {
    expect(violations('if (given.secret === stored.secret) return ok;'), 'a === on a secret is found').toHaveLength(1);
    expect(violations('if (credentialHash !== expected) no();'), 'a !== on a hash is found').toHaveLength(1);
    expect(violations('if (same(await sha256(salt + code), row.hash)) ok();'), 'the constant-time helper is not flagged').toHaveLength(0);
    expect(violations("if (typeof token !== 'string' || token.length > MAX) no();"), 'a type check and a length check are not flagged').toHaveLength(0);
  });

  it('no file in the identity worker compares a credential, secret, token or hash with == or ===', () => {
    const files = readdirSync(IDENTITY).filter((f) => f.endsWith('.ts'));
    expect(files.includes('service-credentials.ts'), 'the credentials module is among the files scanned').toBe(true);
    const found = files.flatMap((f) => violations(readFileSync(join(IDENTITY, f), 'utf8')).map((l) => `${f}: ${l.trim()}`));
    expect(found, 'comparisons of secret-like values with == or ===').toEqual([]);
  });
});
