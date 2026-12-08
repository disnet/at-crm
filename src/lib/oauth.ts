import {
  AuthMethodUnsatisfiableError,
  BrowserOAuthClient,
  TokenInvalidError,
  TokenRefreshError,
  TokenRevokedError,
  type OAuthSession
} from '@atproto/oauth-client-browser';
import { OAUTH_SCOPE } from './space';

let clientPromise: Promise<BrowserOAuthClient> | null = null;

type OAuthClientOptions = {
  forceFresh?: boolean;
};

/**
 * Lazily construct the atproto OAuth client. Must be called from the browser.
 * - localhost / 127.0.0.1 dev: uses the loopback client_id with our Vite port
 *   as the redirect URI. The library will auto-redirect `localhost` → `127.0.0.1`
 *   so IndexedDB origins line up between auth start and callback.
 * - Production: expects a hosted `client-metadata.json` at the site root.
 */
export function resetOAuthClient(): void {
  clientPromise = null;
}

export function isRecoverableOAuthClientError(err: unknown): boolean {
  const msg = (err as { message?: string } | null)?.message?.toLowerCase() ?? '';
  return /database (?:is )?closed|disposed|invalidstateerror/.test(msg);
}

export function getOAuthClient(options: OAuthClientOptions = {}): Promise<BrowserOAuthClient> {
  if (options.forceFresh) {
    resetOAuthClient();
  }

  if (!clientPromise) {
    const { origin, hostname, port, protocol } = window.location;
    const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

    let clientId: string;
    if (isLoopback) {
      const redirect = `http://127.0.0.1${port ? `:${port}` : ''}/login`;
      const params = new URLSearchParams({
        scope: OAUTH_SCOPE,
        redirect_uri: redirect
      });
      clientId = `http://localhost?${params.toString()}`;
    } else if (protocol !== 'https:') {
      throw new Error('atproto OAuth requires HTTPS outside of loopback dev.');
    } else {
      clientId = `${origin}/client-metadata.json`;
    }

    clientPromise = BrowserOAuthClient.load({
      clientId,
      handleResolver: 'https://bsky.social'
    }).catch((err) => {
      resetOAuthClient();
      throw err;
    });
  }
  return clientPromise;
}

/** Restores the stored OAuth session for `did`, or throws if it's gone. */
export async function restoreSession(did: string): Promise<OAuthSession> {
  const client = await getOAuthClient();
  try {
    return await client.restore(did);
  } catch (err) {
    if (!isRecoverableOAuthClientError(err)) throw err;
    const fresh = await getOAuthClient({ forceFresh: true });
    return fresh.restore(did);
  }
}

/** True when a restore failed because the session is really gone (expired,
 *  revoked or never stored), as opposed to a transient network error. */
export function isSessionGoneError(err: unknown): boolean {
  if (
    err instanceof TokenRefreshError ||
    err instanceof TokenRevokedError ||
    err instanceof TokenInvalidError ||
    err instanceof AuthMethodUnsatisfiableError
  ) {
    return true;
  }
  const name = (err as { name?: string } | null)?.name ?? '';
  const msg = (err as { message?: string } | null)?.message ?? '';
  // No stored session for this DID at all.
  return name === 'SessionNotFoundError' || /session.*(not found|deleted)|no session/i.test(msg);
}
