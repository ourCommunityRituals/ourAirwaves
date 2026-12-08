/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe } from 'vitest';
import { makeWorld } from '../ow-signin/harness';
import { createWave2 } from './under-test';

export { must, refusedBy, signedIn, decodePayload, num, ACCOUNT, CLIENT, pkcePair } from '../ow-signin/harness';

/**
 * Born red on purpose: without RED_FIRST=1 these suites are skipped and CI is
 * untouched; with it they run and fail on the assertions. The build removes the
 * switch in the same PR as the code.
 */
export const RED_FIRST = process.env.RED_FIRST === '1';
export const redDescribe: typeof describe = (RED_FIRST ? describe : describe.skip) as typeof describe;

/** The real wave 1 service plus the wave 2 surfaces, sharing one clock. */
export function world2() {
  const w = makeWorld();
  const w2 = createWave2(w.svc, { clock: w.clock });
  return { ...w, w2 };
}

export const ALLOWED_CLAIMS = ['iss', 'aud', 'sub', 'brand', 'role', 'designations', 'iat', 'nbf', 'exp', 'jti'];
