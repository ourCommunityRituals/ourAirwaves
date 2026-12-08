/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * THE ONE SEAM for wave 2 (ADR-018 Decision 12: R4, R9 to R14).
 *
 * `createIdentityService` is the REAL service from wave 1. Everything new is
 * reached through `createWave2(svc, deps)`, which today is a stub: every method
 * answers { ok: false, rule: 'not_built' } and does nothing else. The build
 * replaces this one function with the real surfaces (cookie, audit, brand
 * switch, passkey registration, legacy profiles, service credentials, sign-in
 * page) and removes the RED_FIRST switch in the same PR. No assertion, rule id
 * or name is edited to make a test pass.
 *
 * `handle` is the real Worker, used only for the public-route cookie guards.
 */
export { createIdentityService } from '../ow-signin/under-test';
export { handle } from '../../../worker/index';

const notBuilt = () => ({ ok: false as const, rule: 'not_built' });

function deepStub(): any {
  return new Proxy(function () {}, {
    get: (_t, prop) => (prop === 'then' ? undefined : deepStub()),
    apply: () => notBuilt(),
  });
}

/** New surfaces, grouped as: web, logs, audit, brand, passkeys, recovery, legacy, serviceCredentials, page, debug. */
export function createWave2(_svc: any, _deps: any): any {
  return deepStub();
}
