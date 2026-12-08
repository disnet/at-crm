<script lang="ts">
  import Sidebar from '$lib/components/Sidebar.svelte';
  import ThreadView from '$lib/components/ThreadView.svelte';
  import ContextPanel from '$lib/components/ContextPanel.svelte';
  import ProfileView from '$lib/components/ProfileView.svelte';
  import SearchOverlay from '$lib/components/SearchOverlay.svelte';
  import RemindersPanel from '$lib/components/RemindersPanel.svelte';
  import QuickCapture from '$lib/components/QuickCapture.svelte';
  import AddPersonOverlay from '$lib/components/AddPersonOverlay.svelte';
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { liveQuery, type Subscription } from 'dexie';
  import LoaderIcon from '@lucide/svelte/icons/loader-circle';
  import { attachSpace, db, detachSpace, flushSpace, syncAtmosphereMutuals } from '$lib/db';
  import type { Contact } from '$lib/data';
  import { getUser, clearUser, type AuthUser } from '$lib/auth';
  import { getOAuthClient, isSessionGoneError, restoreSession } from '$lib/oauth';
  import { ContactSpace, SpacesUnsupportedError } from '$lib/space';

  type Screen = 'thread' | 'profile';

  let contacts = $state<Contact[]>([]);
  let activeId = $state<string | null>(null);
  let screen = $state<Screen>('thread');
  let searchOpen = $state(false);
  let remindersOpen = $state(false);
  let quickOpen = $state(false);
  let addPersonOpen = $state(false);
  let contextCollapsed = $state(true);
  let user = $state<AuthUser | null>(null);
  let signingOut = $state(false);
  let syncingMutuals = $state(false);
  /** Opening the user's space: loading until contacts are in the local cache. */
  let spaceStatus = $state<'loading' | 'ready' | 'error'>('loading');
  let spaceError = $state<string | null>(null);
  const syncAbort = new AbortController();
  let sub: Subscription | null = null;

  let activeContact = $derived((activeId && contacts.find((c) => c.id === activeId)) || null);

  onMount(() => {
    const u = getUser();
    if (!u) {
      goto('/login');
      return;
    }
    user = u;

    try {
      const saved = localStorage.getItem('crm_activeId');
      if (saved) activeId = saved;
      contextCollapsed = localStorage.getItem('crm_contextVisible') !== '1';
      localStorage.removeItem('crm_contextCollapsed');
    } catch {
      // localStorage unavailable (private mode, quota, etc.)
    }

    void start(u);

    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchOpen = true;
      }
    };
    window.addEventListener('keydown', onKey);
    // Push queued writes before the page goes away. Whatever doesn't make it
    // is remembered as unsynced and re-sent on the next load.
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushSpace();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', flushSpace);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', flushSpace);
      syncAbort.abort();
      sub?.unsubscribe();
      void detachSpace();
      window.removeEventListener('keydown', onKey);
    };
  });

  /**
   * Restores the OAuth session, makes sure the user's personal space exists,
   * and loads it into the local cache. Sends the user back to sign-in when the
   * session is gone, predates spaces, or their PDS can't do spaces.
   */
  async function openSpace(u: AuthUser): Promise<boolean> {
    spaceStatus = 'loading';
    spaceError = null;
    let session;
    try {
      session = await restoreSession(u.did);
    } catch (err) {
      if (!isSessionGoneError(err)) {
        // Offline or a server blip: keep the user signed in and offer a retry.
        console.warn('Could not restore session', err);
        spaceError = "Couldn't reach your PDS. Check your connection and try again.";
        spaceStatus = 'error';
        return false;
      }
      console.warn('Session expired or revoked', err);
      clearUser();
      await goto('/login');
      return false;
    }
    try {
      const remote = new ContactSpace(session);
      await remote.ensureSpace();
      await attachSpace(remote);
      spaceStatus = 'ready';
      return true;
    } catch (err) {
      if (err instanceof SpacesUnsupportedError) {
        // A token without our space scope most likely predates spaces: ask for
        // a fresh sign-in. The login page reports it if the PDS still refuses.
        // Drop the old session too, or the login page would restore it and
        // report the stale scope as "unsupported".
        try {
          await (await getOAuthClient()).revoke(u.did);
        } catch {
          // best effort
        }
        clearUser();
        await goto(err.reason === 'scope' ? '/login?reauth=1' : '/login?unsupported=1');
        return false;
      }
      console.error('Opening space failed', err);
      spaceError = (err as { message?: string })?.message ?? 'Something went sideways.';
      spaceStatus = 'error';
      return false;
    }
  }

  async function start(u: AuthUser) {
    const ok = await openSpace(u);
    if (!ok || syncAbort.signal.aborted) return;
    sub?.unsubscribe();
    sub = liveQuery(() => db.contacts.orderBy('order').toArray()).subscribe({
      next: (val) => {
        contacts = val;
        if (activeId && !val.some((c) => c.id === activeId)) activeId = null;
        if (!activeId && val.length > 0) activeId = val[0].id;
      }
    });
    startMutualSync(u);
  }

  function startMutualSync(u: AuthUser) {
    syncingMutuals = true;
    syncAtmosphereMutuals(u, { signal: syncAbort.signal })
      .then((result) => {
        const capped = Object.keys(result.truncated);
        if (capped.length > 0) {
          console.warn(
            `Atmosphere mutual sync hit pagination caps for: ${capped.join(', ')}. ` +
              'Some mutuals may be missing — see FOLLOW_CAP / BSKY_GRAPH_MAX_PAGES.'
          );
        }
      })
      .catch((err) => {
        if (syncAbort.signal.aborted) return;
        console.warn('Atmosphere mutual sync failed', err);
      })
      .finally(() => {
        syncingMutuals = false;
      });
  }

  $effect(() => {
    try {
      if (activeId) localStorage.setItem('crm_activeId', activeId);
      else localStorage.removeItem('crm_activeId');
    } catch {
      // localStorage unavailable (private mode, quota, etc.)
    }
  });

  $effect(() => {
    try {
      if (contextCollapsed) localStorage.removeItem('crm_contextVisible');
      else localStorage.setItem('crm_contextVisible', '1');
    } catch {
      // localStorage unavailable (private mode, quota, etc.)
    }
  });

  function selectContact(id: string) {
    activeId = id;
    screen = 'thread';
  }

  async function signOut() {
    if (signingOut) return;
    signingOut = true;
    syncAbort.abort();
    await detachSpace();
    const u = user;
    try {
      if (u) {
        try {
          const client = await getOAuthClient();
          await client.revoke(u.did);
        } catch (err) {
          console.warn('Remote revoke failed; clearing local session anyway', err);
        }
      }
    } finally {
      clearUser();
      user = null;
      signingOut = false;
      await goto('/login');
    }
  }
</script>

{#if user && spaceStatus !== 'ready'}
<main class="opening" aria-live="polite">
  {#if spaceStatus === 'loading'}
    <span class="opening-spin"><LoaderIcon size={18} strokeWidth={2.2} /></span>
    <p class="opening-label">opening your space…</p>
  {:else}
    <h1 class="opening-title">Couldn't open your space.</h1>
    <p class="opening-detail">{spaceError}</p>
    <div class="opening-actions">
      <button type="button" class="opening-btn primary" onclick={() => user && start(user)}>
        Try again
      </button>
      <button type="button" class="opening-btn" onclick={signOut} disabled={signingOut}>
        Sign out
      </button>
    </div>
  {/if}
</main>
{:else if user}
<div class="shell">
  <Sidebar
    {contacts}
    {activeId}
    {user}
    {signingOut}
    {syncingMutuals}
    onSelect={selectContact}
    onSearch={() => (searchOpen = true)}
    onReminders={() => (remindersOpen = true)}
    onAddPerson={() => (addPersonOpen = true)}
    onSignOut={signOut}
  />

  {#if screen === 'profile' && activeContact}
    <ProfileView contact={activeContact} onBack={() => (screen = 'thread')} />
  {:else}
    <ThreadView
      contact={activeContact}
      onOpenProfile={() => (screen = 'profile')}
      onQuickCapture={() => (quickOpen = true)}
      {contextCollapsed}
      onToggleContext={() => (contextCollapsed = !contextCollapsed)}
    />
    {#if !contextCollapsed}
      <ContextPanel contact={activeContact} onOpenProfile={() => (screen = 'profile')} />
    {/if}
  {/if}
</div>

{#if searchOpen}
  <SearchOverlay {contacts} onClose={() => (searchOpen = false)} onSelect={selectContact} />
{/if}
{#if remindersOpen}
  <RemindersPanel {contacts} onClose={() => (remindersOpen = false)} onSelect={selectContact} />
{/if}
{#if quickOpen}
  <QuickCapture onClose={() => (quickOpen = false)} />
{/if}
{#if addPersonOpen}
  <AddPersonOverlay onClose={() => (addPersonOpen = false)} onAdded={selectContact} />
{/if}
{/if}

<style>
  .opening {
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-3);
    padding: var(--sp-7);
    text-align: center;
    position: relative;
    z-index: 1;
    color: var(--text-muted);
  }
  .opening-spin {
    display: inline-flex;
    color: var(--accent);
    animation: opening-spin 900ms linear infinite;
  }
  @keyframes opening-spin {
    to {
      transform: rotate(360deg);
    }
  }
  .opening-label {
    font-family: var(--font-display);
    font-size: var(--fs-md);
  }
  .opening-title {
    font-family: var(--font-display);
    font-size: var(--fs-xl);
    font-weight: 400;
    color: var(--text-strong);
  }
  .opening-detail {
    max-width: 44ch;
    font-size: var(--fs-sm);
  }
  .opening-actions {
    display: flex;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }
  .opening-btn {
    font: inherit;
    font-size: var(--fs-sm);
    padding: var(--sp-2) var(--sp-4);
    border-radius: var(--r-pill);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    cursor: pointer;
    transition: background var(--dur-fast) var(--ease-out-quart);
  }
  .opening-btn:hover {
    background: var(--surface-alt);
  }
  .opening-btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--surface);
  }
  .opening-btn.primary:hover {
    background: var(--accent-deep);
  }
  @media (prefers-reduced-motion: reduce) {
    .opening-spin {
      animation: none;
    }
  }
  .shell {
    display: flex;
    height: 100vh;
    width: 100vw;
    overflow: hidden;
    position: relative;
    z-index: 1;
  }
</style>
