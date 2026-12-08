import Dexie, { type Table } from 'dexie';
import {
  formatAddress,
  type AtmoSource,
  type Contact,
  type Message,
  type NoteEntry,
  type SourceKey
} from './data';
import { fetchSifaProfile, getProfile, type ActorTypeahead } from './atproto';
import { findAtmosphereMutuals, mapWithLimit } from './atmo';
import type { ContactSpace } from './space';

class CrmDB extends Dexie {
  contacts!: Table<Contact, string>;

  constructor() {
    super('crm');
    this.version(1).stores({ contacts: 'id, order' });
    // v2 reshaped Contact (drops mock seed + adds sifa). Old rows were stale — cleared.
    this.version(2)
      .stores({ contacts: 'id, order' })
      .upgrade((tx) => tx.table('contacts').clear());
    // v3 adds mutualSources / discoveredVia. Existing rows backfill in place
    // — they were added manually, so default discoveredVia to 'manual'.
    this.version(3)
      .stores({ contacts: 'id, order' })
      .upgrade((tx) =>
        tx
          .table('contacts')
          .toCollection()
          .modify((c: Contact) => {
            if (!Array.isArray(c.mutualSources)) c.mutualSources = [];
            if (!c.discoveredVia) c.discoveredVia = 'manual';
          })
      );
  }
}

export const db = new CrmDB();

/*
 * Remote storage. Contacts live in the user's atproto personal space; Dexie is
 * the local cache the UI's liveQuery reads from. Every write below lands in
 * Dexie first and is then queued for upload via `pushContact`.
 */

let space: ContactSpace | null = null;

// Which DID the local cache belongs to. Guards the one-time upload of
// pre-spaces local data so it can't leak into a different account's space.
const DB_OWNER_KEY = 'crm_dbOwner';
const SIFA_BACKFILL_CONCURRENCY = 4;

async function pushContact(id: string): Promise<void> {
  if (!space) return;
  const row = await db.contacts.get(id);
  if (row) space.queuePut(row);
}

/**
 * Whether unowned local data (from before `crm_dbOwner` existed) belongs to
 * `did`. Only when the mutual-sync throttle key shows `did`, and no one else,
 * has used this browser.
 */
function legacyCacheBelongsTo(did: string): boolean {
  try {
    let ours = false;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(`${ATMO_SYNC_KEY_PREFIX}:`)) continue;
      if (key === atmoSyncKey(did)) ours = true;
      else return false;
    }
    return ours;
  } catch {
    return false;
  }
}

/**
 * Makes `remote` the backing store and loads its contacts into the local
 * cache. When the cache belongs to this account, local contacts the space
 * doesn't have yet (pre-spaces data, or an interrupted upload) and local edits
 * that never made it up are kept and queued for upload instead of being
 * overwritten.
 */
export async function attachSpace(remote: ContactSpace): Promise<void> {
  space = remote;
  let owner: string | null = null;
  try {
    owner = localStorage.getItem(DB_OWNER_KEY);
  } catch {
    // localStorage unavailable
  }
  const ownsCache = owner ? owner === remote.did : legacyCacheBelongsTo(remote.did);

  const [stored, local] = await Promise.all([remote.listContacts(), db.contacts.toArray()]);
  const unsynced = remote.unsyncedIds();
  const storedIds = new Set(stored.map((c) => c.id));
  const toUpload = ownsCache ? local.filter((c) => !storedIds.has(c.id) || unsynced.has(c.id)) : [];
  const uploadIds = new Set(toUpload.map((c) => c.id));

  // Keep each device's cached Sifa data; it isn't stored in the space.
  const localById = new Map(local.map((c) => [c.id, c]));
  const rows: Contact[] = [
    ...stored
      .filter((c) => !uploadIds.has(c.id))
      .map((c) => ({ ...c, sifa: localById.get(c.id)?.sifa ?? null })),
    ...toUpload
  ];
  await db.transaction('rw', db.contacts, async () => {
    await db.contacts.clear();
    await db.contacts.bulkPut(rows);
  });
  try {
    localStorage.setItem(DB_OWNER_KEY, remote.did);
  } catch {
    // localStorage unavailable
  }
  for (const c of toUpload) remote.queuePut(c);

  const missingSifa = rows.filter((c) => !c.sifa).map((c) => c.did);
  void mapWithLimit(missingSifa, SIFA_BACKFILL_CONCURRENCY, (did) =>
    refreshSifa(did).catch(() => undefined)
  );
}

/** Stops writing to the space, after pushing whatever is still queued. */
export async function detachSpace(): Promise<void> {
  const s = space;
  space = null;
  if (!s) return;
  await s.flush().catch(() => undefined);
  s.close();
}

/** Best-effort push of queued writes, e.g. when the page is being hidden. */
export function flushSpace(): void {
  void space?.flush();
}

const ATMO_SYNC_KEY_PREFIX = 'crm_atmoSyncedAt';
const ATMO_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12h

// Scoped per-DID so signing into a different account triggers a fresh sync
// even within the throttle window — the previous user's contacts stay in
// IndexedDB and would otherwise mask the new user's mutuals.
function atmoSyncKey(did: string): string {
  return `${ATMO_SYNC_KEY_PREFIX}:${did}`;
}

function initialsFrom(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '··';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function avatarColorForDid(did: string): string {
  let h = 0;
  for (let i = 0; i < did.length; i++) h = (h * 31 + did.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return `oklch(68% 0.13 ${hue})`;
}

export type AddContactOpts = {
  handleHint?: string;
  avatarHint?: string;
  displayNameHint?: string;
  mutualSources?: AtmoSource[];
  discoveredVia?: 'manual' | 'mutual';
  signal?: AbortSignal;
};

export async function addContactFromDid(did: string, opts: AddContactOpts = {}): Promise<Contact> {
  const existing = await db.contacts.get(did);
  if (existing) return existing;

  const [profile, sifa] = await Promise.all([
    getProfile(did, opts.signal).catch(() => null),
    fetchSifaProfile(did, opts.signal).catch(() => null)
  ]);

  const handle = profile?.handle ?? opts.handleHint ?? did;
  const name = profile?.displayName?.trim() || opts.displayNameHint?.trim() || handle;

  const primaryPosition =
    sifa?.positions.find((p) => p.isPrimary && !p.endedAt) ??
    sifa?.positions.find((p) => !p.endedAt) ??
    sifa?.positions[0] ??
    null;

  const tagline =
    sifa?.self?.headline?.trim() ||
    (primaryPosition ? `${primaryPosition.title} · ${primaryPosition.company}` : '') ||
    profile?.description?.split('\n')[0]?.trim() ||
    `@${handle}`;

  const primaryExternal =
    sifa?.externalAccounts.find((e) => e.isPrimary) ?? sifa?.externalAccounts[0] ?? null;

  const url = primaryExternal?.url || `https://bsky.app/profile/${handle}`;

  const last = await db.contacts.orderBy('order').last();
  const order = (last?.order ?? 0) + 1;

  const contact: Contact = {
    id: did,
    order,
    did,
    handle,
    name,
    initials: initialsFrom(name),
    avatarColor: avatarColorForDid(did),
    avatarUrl: profile?.avatar ?? opts.avatarHint,
    bio: profile?.description?.trim() || undefined,
    tagline,
    location: formatAddress(sifa?.self?.location),
    url,
    sources: ['bluesky'],
    lastMsg: `@${handle}`,
    lastActive: 'Just added',
    unread: 0,
    reminder: null,
    threads: { bluesky: [] },
    sifa,
    mutualSources: opts.mutualSources ? [...opts.mutualSources] : [],
    discoveredVia: opts.discoveredVia ?? 'manual'
  };

  await db.contacts.put(contact);
  await pushContact(contact.id);
  return contact;
}

export async function addContactFromBluesky(actor: ActorTypeahead): Promise<Contact> {
  return addContactFromDid(actor.did, {
    handleHint: actor.handle,
    avatarHint: actor.avatar,
    displayNameHint: actor.displayName,
    discoveredVia: 'manual'
  });
}

function mergeAtmoSources(prev: AtmoSource[] | undefined, incoming: AtmoSource[]): AtmoSource[] {
  const order: AtmoSource[] = ['bluesky', 'sifa', 'tangled'];
  const set = new Set<AtmoSource>(prev ?? []);
  for (const s of incoming) set.add(s);
  return order.filter((s) => set.has(s));
}

function sameAtmoSources(a: AtmoSource[], b: AtmoSource[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export type AtmoSyncResult = {
  added: number;
  annotated: number;
  total: number;
  /** Platforms whose follow lists we couldn't exhaustively fetch — there are
   *  likely additional mutuals beyond what was synced. */
  truncated: Partial<Record<AtmoSource, boolean>>;
};

const MUTUAL_SEED_CONCURRENCY = 6;
const MUTUAL_HYDRATE_CONCURRENCY = 4;

/**
 * Seeds a Contact for a mutual using only the public Bluesky profile, deferring
 * the much-heavier Sifa fan-out (PDS resolve + ~7 listRecords) to a follow-up
 * pass. Lets the sync UI clear quickly even when the user has hundreds of
 * mutuals; Sifa data fills in lazily.
 */
async function seedMutualContact(
  did: string,
  sources: AtmoSource[],
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false;
  const existing = await db.contacts.get(did);
  if (existing) return false;

  const profile = await getProfile(did, signal).catch(() => null);
  if (signal?.aborted) return false;

  const handle = profile?.handle ?? did;
  const name = profile?.displayName?.trim() || handle;
  const tagline = profile?.description?.split('\n')[0]?.trim() || `@${handle}`;

  const last = await db.contacts.orderBy('order').last();
  const order = (last?.order ?? 0) + 1;

  const contact: Contact = {
    id: did,
    order,
    did,
    handle,
    name,
    initials: initialsFrom(name),
    avatarColor: avatarColorForDid(did),
    avatarUrl: profile?.avatar,
    bio: profile?.description?.trim() || undefined,
    tagline,
    location: undefined,
    url: `https://bsky.app/profile/${handle}`,
    sources: ['bluesky'],
    lastMsg: `@${handle}`,
    lastActive: 'Just added',
    unread: 0,
    reminder: null,
    threads: { bluesky: [] },
    sifa: null,
    mutualSources: [...sources],
    discoveredVia: 'mutual'
  };

  await db.contacts.put(contact);
  await pushContact(contact.id);
  return true;
}

/**
 * Discovers atmosphere mutuals for the signed-in user and seeds them as
 * contacts (or annotates existing contacts with their mutual sources).
 * Existing manual contacts keep `discoveredVia: 'manual'` — they just gain
 * platform tags. Throttled to once per `ATMO_SYNC_INTERVAL_MS` per browser.
 */
export async function syncAtmosphereMutuals(
  user: { did: string },
  opts: { force?: boolean; signal?: AbortSignal } = {}
): Promise<AtmoSyncResult> {
  const { signal } = opts;
  const syncKey = atmoSyncKey(user.did);
  if (!opts.force) {
    try {
      const last = Number(localStorage.getItem(syncKey) ?? '0');
      if (last && Date.now() - last < ATMO_SYNC_INTERVAL_MS) {
        return { added: 0, annotated: 0, total: 0, truncated: {} };
      }
    } catch {
      // localStorage unavailable — proceed anyway.
    }
  }

  const { mutuals, truncated } = await findAtmosphereMutuals(user, signal);
  if (signal?.aborted) return { added: 0, annotated: 0, total: 0, truncated };

  // Annotate existing contacts up front (cheap — local DB only).
  let annotated = 0;
  const toSeed: Array<{ did: string; sources: AtmoSource[] }> = [];
  for (const [did, sources] of mutuals) {
    if (signal?.aborted) return { added: 0, annotated, total: mutuals.size, truncated };
    const existing = await db.contacts.get(did);
    if (existing) {
      const merged = mergeAtmoSources(existing.mutualSources, sources);
      if (!sameAtmoSources(existing.mutualSources ?? [], merged)) {
        await db.contacts.update(did, { mutualSources: merged });
        await pushContact(did);
        annotated++;
      }
    } else {
      toSeed.push({ did, sources });
    }
  }

  // Seed minimal contacts in parallel — one Bluesky profile call each, no Sifa
  // yet. Concurrency-limited so we don't hammer the appview.
  const seeded = await mapWithLimit(toSeed, MUTUAL_SEED_CONCURRENCY, ({ did, sources }) =>
    seedMutualContact(did, sources, signal).catch(() => false)
  );
  const added = seeded.filter(Boolean).length;
  if (signal?.aborted) return { added, annotated, total: mutuals.size, truncated };

  // Hydrate Sifa for newly-seeded contacts in the background. Fire-and-forget
  // so the sync pill clears as soon as the basic profiles land; Sifa pickups
  // ride on the same liveQuery into the UI when each row's update commits.
  const seededDids = toSeed.filter((_, i) => seeded[i]).map((m) => m.did);
  void mapWithLimit(seededDids, MUTUAL_HYDRATE_CONCURRENCY, (did) =>
    refreshSifa(did, signal).catch(() => undefined)
  );

  // If the caller bailed mid-flight, don't stamp the throttle — we want the
  // next mount to retry rather than skip-because-already-synced.
  if (!signal?.aborted) {
    try {
      localStorage.setItem(syncKey, String(Date.now()));
    } catch {
      // localStorage unavailable — the next run will just re-sync.
    }
  }

  return { added, annotated, total: mutuals.size, truncated };
}

function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `id_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

function nowTs(): string {
  return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function previewOf(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 80 ? t.slice(0, 77) + '…' : t;
}

async function appendToThread(
  contactId: string,
  source: SourceKey,
  entry: Message | NoteEntry,
  lastMsgPreview: string
): Promise<void> {
  const existing = await db.contacts.get(contactId);
  if (!existing) return;
  const prior = existing.threads[source] ?? [];
  const threads = { ...existing.threads, [source]: [...prior, entry] };
  const sources = existing.sources.includes(source)
    ? existing.sources
    : [...existing.sources, source];
  await db.contacts.update(contactId, {
    threads,
    sources,
    lastMsg: lastMsgPreview,
    lastActive: 'Just now'
  });
  await pushContact(contactId);
}

export async function addNote(
  contactId: string,
  text: string,
  type: NoteEntry['type'] = 'note'
): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;
  const note: NoteEntry = { id: newId(), type, text: trimmed, ts: nowTs() };
  await appendToThread(contactId, 'notes', note, previewOf(trimmed));
}

export async function sendMockMessage(
  contactId: string,
  source: SourceKey,
  text: string
): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;

  const outgoing: Message = {
    id: newId(),
    dir: 'out',
    text: trimmed,
    ts: nowTs()
  };
  await appendToThread(contactId, source, outgoing, previewOf(trimmed));

  const channelLabel =
    source === 'email'
      ? 'email'
      : source === 'bluesky'
        ? 'DM on Bluesky'
        : source === 'telegram'
          ? 'Telegram message'
          : source === 'signal'
            ? 'Signal message'
            : 'message';
  const logNote: NoteEntry = {
    id: newId(),
    type: 'note',
    text: `Mocked sending ${channelLabel}: "${previewOf(trimmed)}"`,
    ts: nowTs()
  };
  await appendToThread(contactId, 'notes', logNote, previewOf(trimmed));

  const replies = [
    'Thanks for the ping!',
    'Got it — will take a look.',
    'Appreciate you reaching out.',
    'Sounds good, let me think on it.',
    'Ha, same energy. More soon.'
  ];
  const replyText = replies[Math.floor(Math.random() * replies.length)];
  setTimeout(async () => {
    const reply: Message = {
      id: newId(),
      dir: 'in',
      text: replyText,
      ts: nowTs()
    };
    await appendToThread(contactId, source, reply, previewOf(replyText));
  }, 1400);
}

/** Refreshes the cached Sifa profile. Local-only: Sifa data is public and
 *  re-fetched per device, so it isn't written to the space. */
export async function refreshSifa(did: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  const existing = await db.contacts.get(did);
  if (!existing) return;
  const sifa = await fetchSifaProfile(did, signal).catch(() => null);
  if (!sifa || signal?.aborted) return;
  await db.contacts.update(did, {
    sifa,
    location: formatAddress(sifa.self?.location) ?? existing.location
  });
}
