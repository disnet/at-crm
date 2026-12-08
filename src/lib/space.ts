/**
 * atproto spaces storage for the user's contacts.
 *
 * Contacts live as records in a *personal space* owned by the signed-in
 * account (`com.atproto.personalspace.policy`): readable only by the account
 * and the apps it authorizes, stored on the user's own PDS. Dexie stays as the
 * local cache the UI reads from; this module is the remote source of truth.
 *
 * Spec: https://github.com/bluesky-social/proposals/tree/main/0016-permissioned-data
 */

import type { OAuthSession } from '@atproto/oauth-client-browser';
import { ScopePermissions } from '@atproto/oauth-scopes';
import type { Contact } from './data';

/** Space type NSID. One space per account, keyed `self`. */
export const SPACE_TYPE = 'com.disnetdev.crm.contacts';
export const SPACE_KEY = 'self';
/** Record collection for a single contact. rkey is the contact's DID. */
export const CONTACT_COLLECTION = 'com.disnetdev.crm.contact';

const SPACE_SCOPE = `space:${SPACE_TYPE}?skey=${SPACE_KEY}&collection=${CONTACT_COLLECTION}&manage=create`;

/** OAuth scope requested at sign-in (client metadata + loopback client id). */
export const OAUTH_SCOPE = `atproto ${SPACE_SCOPE}`;

export function spaceRefFor(did: string): string {
  return `at:space/${did}/${SPACE_TYPE}/${SPACE_KEY}`;
}

export type SpacesUnsupportedReason =
  /** The granted OAuth token carries no space permission for us. On a fresh
   *  sign-in this means the PDS's auth server doesn't know `space:` scopes. */
  | 'scope'
  /** The PDS doesn't implement `com.atproto.space.*`. */
  | 'endpoint';

export class SpacesUnsupportedError extends Error {
  constructor(readonly reason: SpacesUnsupportedReason) {
    super(
      reason === 'scope'
        ? 'Your PDS did not grant access to atproto spaces.'
        : 'Your PDS does not support atproto spaces yet.'
    );
    this.name = 'SpacesUnsupportedError';
  }
}

export class XrpcError extends Error {
  constructor(
    readonly status: number,
    readonly error: string | undefined,
    message: string | undefined
  ) {
    super(message || error || `XRPC request failed (${status})`);
    this.name = 'XrpcError';
  }
}

function isUnimplemented(err: unknown): boolean {
  if (!(err instanceof XrpcError)) return false;
  if (err.status === 501) return true;
  return err.error === 'MethodNotImplemented' || err.error === 'XRPCNotSupported';
}

/** Fields stored remotely. `sifa` is a cache of public profile data and is
 *  re-fetched per device, so it stays out of the space record. */
type StoredContact = Omit<Contact, 'sifa'>;

type ListRecordsOutput = {
  cursor?: string;
  records: { collection: string; rkey: string; cid: string; value?: Record<string, unknown> }[];
};

const WRITE_BATCH = 50;
const FLUSH_DELAY_MS = 400;
const RETRY_DELAY_MS = 10_000;
const UNSYNCED_KEY_PREFIX = 'crm_unsynced';

export class ContactSpace {
  readonly did: string;
  readonly space: string;
  /** rkeys known to exist remotely, so batched writes pick create vs update. */
  private known = new Set<string>();
  private pending = new Map<string, StoredContact>();
  /** Contact ids written locally but not yet confirmed by the space. Mirrored
   *  to localStorage so a reload doesn't overwrite them with stale remote data. */
  private unsynced: Set<string>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private batchSize = WRITE_BATCH;
  private mismatchRetried = false;
  private closed = false;

  constructor(private session: OAuthSession) {
    this.did = session.did;
    this.space = spaceRefFor(session.did);
    this.unsynced = new Set(readJson<string[]>(this.unsyncedKey) ?? []);
  }

  private get unsyncedKey(): string {
    return `${UNSYNCED_KEY_PREFIX}:${this.did}`;
  }

  private saveUnsynced(): void {
    try {
      if (this.unsynced.size) {
        localStorage.setItem(this.unsyncedKey, JSON.stringify([...this.unsynced]));
      } else {
        localStorage.removeItem(this.unsyncedKey);
      }
    } catch {
      // localStorage unavailable
    }
  }

  unsyncedIds(): Set<string> {
    return new Set(this.unsynced);
  }

  /** Stop retrying. Anything still unsynced is picked up on the next attach. */
  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async xrpc<T>(
    nsid: string,
    opts: { params?: Record<string, string>; body?: unknown } = {}
  ): Promise<T> {
    const qs = opts.params ? `?${new URLSearchParams(opts.params)}` : '';
    const init: RequestInit =
      opts.body === undefined
        ? { method: 'GET' }
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(opts.body)
          };
    const res = await this.session.fetchHandler(`/xrpc/${nsid}${qs}`, init);
    if (!res.ok) {
      let body: { error?: string; message?: string } = {};
      try {
        body = await res.json();
      } catch {
        // non-JSON error body
      }
      throw new XrpcError(res.status, body.error, body.message);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  /**
   * Confirms the session can use spaces and makes sure our personal space
   * exists, creating it on first use. Throws `SpacesUnsupportedError` when the
   * PDS can't do spaces.
   */
  async ensureSpace(): Promise<void> {
    const { scope } = await this.session.getTokenInfo(false);
    if (!hasSpaceScope(scope, this.did)) throw new SpacesUnsupportedError('scope');

    try {
      await this.xrpc('com.atproto.space.getSpace', { params: { space: this.space } });
      return;
    } catch (err) {
      if (isUnimplemented(err)) throw new SpacesUnsupportedError('endpoint');
      if (!(err instanceof XrpcError) || err.error !== 'SpaceNotFound') throw err;
    }

    try {
      await this.xrpc('com.atproto.space.createSpace', {
        body: {
          spaceType: SPACE_TYPE,
          skey: SPACE_KEY,
          policy: { $type: 'com.atproto.personalspace.policy' }
        }
      });
    } catch (err) {
      if (isUnimplemented(err)) throw new SpacesUnsupportedError('endpoint');
      if (err instanceof XrpcError && err.error === 'UnsupportedPolicy') {
        throw new SpacesUnsupportedError('endpoint');
      }
      // Lost a race with another tab — the space is there, which is all we need.
      if (err instanceof XrpcError && err.error === 'SpaceAlreadyExists') return;
      throw err;
    }
  }

  async listContacts(): Promise<StoredContact[]> {
    const known = new Set<string>();
    const out: StoredContact[] = [];
    for await (const r of this.listRecords(false)) {
      known.add(r.rkey);
      if (r.value) out.push(fromRecord(r.rkey, r.value));
    }
    this.known = known;
    return out;
  }

  private async *listRecords(excludeValues: boolean) {
    let cursor: string | undefined;
    do {
      const params: Record<string, string> = {
        space: this.space,
        repo: this.did,
        collection: CONTACT_COLLECTION,
        limit: '100'
      };
      if (excludeValues) params.excludeValues = 'true';
      if (cursor) params.cursor = cursor;
      let data: ListRecordsOutput;
      try {
        data = await this.xrpc<ListRecordsOutput>('com.atproto.space.listRecords', { params });
      } catch (err) {
        // The repo inside the space is created on first write; before that
        // there's simply nothing to list.
        if (err instanceof XrpcError && err.error === 'RepoNotFound') break;
        throw err;
      }
      yield* data.records ?? [];
      cursor = data.records?.length ? data.cursor : undefined;
    } while (cursor);
  }

  private async refreshKnown(): Promise<void> {
    const known = new Set<string>();
    for await (const r of this.listRecords(true)) known.add(r.rkey);
    this.known = known;
  }

  /** Queue a contact for upload. Writes are debounced and batched. */
  queuePut(contact: Contact): void {
    if (this.closed) return;
    this.pending.set(contact.id, toStored(contact));
    this.unsynced.add(contact.id);
    this.saveUnsynced();
    this.schedule(FLUSH_DELAY_MS);
  }

  private schedule(delay: number): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
  }

  /** Push everything queued so far. Resolves once the queue has drained (or
   *  failed — failures are kept and retried later). */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(() => this.flushNow());
    return this.flushing;
  }

  private async flushNow(): Promise<void> {
    while (this.pending.size > 0) {
      const batch = [...this.pending.entries()].slice(0, this.batchSize);
      for (const [id] of batch) this.pending.delete(id);
      const writes = batch.map(([id, value]) => ({
        $type: this.known.has(id)
          ? 'com.atproto.space.applyWrites#update'
          : 'com.atproto.space.applyWrites#create',
        collection: CONTACT_COLLECTION,
        rkey: id,
        value: { $type: CONTACT_COLLECTION, ...value }
      }));
      try {
        await this.xrpc('com.atproto.space.applyWrites', {
          body: { space: this.space, repo: this.did, writes }
        });
        for (const [id] of batch) {
          this.known.add(id);
          if (!this.pending.has(id)) this.unsynced.delete(id);
        }
        this.saveUnsynced();
        this.mismatchRetried = false;
      } catch (err) {
        // Re-queue without clobbering anything newer that arrived meanwhile.
        for (const [id, value] of batch) if (!this.pending.has(id)) this.pending.set(id, value);

        // Request too large (long threads): retry in smaller batches.
        if (err instanceof XrpcError && err.status === 413 && batch.length > 1) {
          this.batchSize = Math.max(1, Math.floor(batch.length / 2));
          continue;
        }
        // A create/update mismatch means our view of what exists is stale.
        // Refresh it and retry once right away; after that, back off.
        const mismatch =
          err instanceof XrpcError &&
          (err.error === 'RecordAlreadyExists' || err.error === 'RecordNotFound');
        const quickRetry = mismatch && !this.mismatchRetried;
        if (mismatch) {
          this.mismatchRetried = true;
          await this.refreshKnown().catch(() => undefined);
        } else {
          console.warn('Saving contacts to your space failed; will retry', err);
        }
        this.schedule(quickRetry ? FLUSH_DELAY_MS : RETRY_DELAY_MS);
        return;
      }
    }
  }
}

function hasSpaceScope(scope: string, did: string): boolean {
  const perms = new ScopePermissions(scope);
  const check = (target: Parameters<ScopePermissions['allowsSpace']>[0]) =>
    perms.allowsSpace(target, { action: 'read' }) &&
    perms.allowsSpace(target, { action: 'create', collection: CONTACT_COLLECTION }) &&
    perms.allowsSpace(target, { action: 'update', collection: CONTACT_COLLECTION });
  // Servers resolve `authority=self` to the user's DID when issuing the token;
  // accept either form in case one doesn't.
  return (
    check({ spaceDid: did as `did:${string}:${string}`, spaceType: SPACE_TYPE, skey: SPACE_KEY }) ||
    check({ authority: 'self', spaceType: SPACE_TYPE, skey: SPACE_KEY })
  );
}

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function toStored(contact: Contact): StoredContact {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { sifa, ...rest } = contact;
  // Round-trip through JSON to drop `undefined` fields and any Svelte proxies.
  return JSON.parse(JSON.stringify(rest)) as StoredContact;
}

function fromRecord(rkey: string, value: Record<string, unknown>): StoredContact {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { $type, ...rest } = value;
  const c = rest as Partial<StoredContact>;
  return {
    ...(c as StoredContact),
    id: rkey,
    did: c.did ?? rkey,
    sources: Array.isArray(c.sources) ? c.sources : ['bluesky'],
    threads: c.threads ?? {},
    reminder: c.reminder ?? null,
    unread: c.unread ?? 0,
    order: c.order ?? 0,
    mutualSources: Array.isArray(c.mutualSources) ? c.mutualSources : [],
    discoveredVia: c.discoveredVia ?? 'manual'
  };
}
