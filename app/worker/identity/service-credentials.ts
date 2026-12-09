/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Credentials between apps (R13). One edge each, at most two live per edge (one
 * old during a scheduled overlap, one new), an immediate revoke with no overlap,
 * and an audit row per use that holds the credential id and never the secret.
 * A secret is held only as a SHA-256 of a 256-bit random value, in the secret
 * store (here: this module's own map), and compared in constant time.
 */
import { b64url, rand, randHex, sha256, same } from './util';

export function createServiceCredentials(deps: { clock: { now(): number } }) {
  const clock = deps.clock;
  const rows = new Map<string, { id: string; edge: string; hash: string; expiresAt: number | null; revoked: boolean }>();
  const audit: { credentialId: string; edge: string; at: number; outcome: 'ok' | 'refused'; rule?: string }[] = [];

  const live = (edge: string) => [...rows.values()].filter((r) => r.edge === edge && !r.revoked && (r.expiresAt === null || clock.now() < r.expiresAt));

  async function issue(edge: string) {
    const secret = b64url(rand(32));
    const row = { id: randHex(8), edge, hash: await sha256(secret), expiresAt: null as number | null, revoked: false };
    rows.set(row.id, row);
    return { ok: true as const, id: row.id, secret };
  }

  const no = (rule: string) => ({ ok: false as const, rule });

  return {
    async create(a: any) {
      if (live(a?.edge).length > 0) return no('r13.two_live');
      return issue(a.edge);
    },

    async rotate(a: any) {
      const current = live(a?.edge);
      if (current.length >= 2) return no('r13.two_live');
      const seconds = Number(a.overlapSeconds);
      if (!Number.isFinite(seconds) || seconds <= 0) return no('r13.overlap');
      const next = await issue(a.edge);
      for (const r of current) r.expiresAt = clock.now() + seconds;
      return next;
    },

    async revoke(a: any) {
      const r = rows.get(String(a?.id));
      if (!r) return no('r13.bad_credential');
      // Only the credential's own edge can revoke it; no edge named is refused the same way.
      if (a?.edge === undefined || r.edge !== a.edge) return no('r13.scope');
      r.revoked = true;
      return { ok: true };
    },

    async use(a: any) {
      const r = rows.get(String(a?.id));
      const given = await sha256(String(a?.secret ?? ''));
      if (!r || !same(given, r.hash)) {
        // An unknown id has no row to write against; a real id is audited, never with the secret tried.
        if (r) audit.push({ credentialId: r.id, edge: String(a?.edge ?? ''), at: clock.now(), outcome: 'refused', rule: 'r13.bad_credential' });
        return no('r13.bad_credential');
      }
      const refuse = (rule: string) => {
        audit.push({ credentialId: r.id, edge: String(a?.edge ?? ''), at: clock.now(), outcome: 'refused', rule });
        return no(rule);
      };
      if (r.revoked) return refuse('r13.revoked');
      if (r.expiresAt !== null && clock.now() >= r.expiresAt) return refuse('r13.expired');
      if (r.edge !== a.edge) return refuse('r13.scope');
      audit.push({ credentialId: r.id, edge: r.edge, at: clock.now(), outcome: 'ok' });
      return { ok: true };
    },

    async list(a: any) {
      return { ok: true, live: live(a?.edge).map((r) => r.id) };
    },

    async audit() {
      return audit.map((x) => ({ ...x }));
    },

    /** Read off a probe on a scratch instance: what the store keeps, and which compare is used. */
    async describe() {
      const probe = createServiceCredentials({ clock });
      const made: any = await probe.create({ edge: 'probe' });
      const rowsOut = probe.snapshot();
      const holdsRaw = JSON.stringify(rowsOut).includes(String(made.secret));
      const good = await probe.use({ id: made.id, secret: made.secret, edge: 'probe' });
      return { ok: true, probed: true, store: holdsRaw ? 'plain' : good.ok ? 'secret_store' : 'broken', compare: (same as any).constantTime === true ? 'constant_time' : 'plain' };
    },

    /** Rows for the test dump: ids and hashes only. */
    snapshot() {
      return [...rows.values()].map((r) => ({ ...r }));
    },
  };
}
