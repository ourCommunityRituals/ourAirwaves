/**
 * The sign-in clients (apps) the OW side service knows: the exact redirect each
 * may use, and the token audience it receives. A PLACEHOLDER registry until the
 * hosting app sets the real one; the service takes `deps.clients` first.
 */
export interface Client {
  redirect: string;
  /** The token `aud`: exactly one app (ow, oa or osr on the OW side). */
  app: string;
}

export const DEFAULT_CLIENTS: Record<string, Client> = {
  'client-ow': { redirect: 'https://ow.test/callback', app: 'ow' },
};
