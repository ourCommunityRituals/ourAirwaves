/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe } from 'vitest';
import { makeWorld } from '../ow-signin/harness';
import { createWave2 } from './under-test';

export { must, refusedBy, signedIn, decodePayload, num, ACCOUNT, CLIENT, pkcePair } from '../ow-signin/harness';

export const redDescribe: typeof describe = describe;

/** The real wave 1 service plus the wave 2 surfaces, sharing one clock. */
export function world2() {
  const w = makeWorld();
  const w2 = createWave2(w.svc, { clock: w.clock });
  return { ...w, w2 };
}

export const ALLOWED_CLAIMS = ['iss', 'aud', 'sub', 'brand', 'role', 'designations', 'iat', 'nbf', 'exp', 'jti'];
