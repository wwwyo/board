/**
 * Where the page keeps the writer token it was given, so that closing and opening the browser does not ask for it
 * again. It lives in the page origin's localStorage (`http://` plus the host and port the board answers on), which no
 * other origin can read, and is gone when the person signs out or the board stops taking it.
 */

const KEY = 'board.token';

/** The storages the page may use; a browser can refuse either (private windows, blocked site data). */
export interface Stores {
  local: Storage | undefined;
  /** Where earlier versions of the page kept the token, for one tab; read once and moved. */
  session: Storage | undefined;
}

function storage(name: 'localStorage' | 'sessionStorage'): Storage | undefined {
  try {
    return window[name];
  } catch {
    return undefined;
  }
}

export function browserStores(): Stores {
  return { local: storage('localStorage'), session: storage('sessionStorage') };
}

function get(store: Storage | undefined): string | null {
  try {
    return store?.getItem(KEY) ?? null;
  } catch {
    return null;
  }
}

function set(store: Storage | undefined, token: string): boolean {
  try {
    store?.setItem(KEY, token);
    return store !== undefined;
  } catch {
    return false;
  }
}

function remove(store: Storage | undefined): void {
  try {
    store?.removeItem(KEY);
  } catch {
    // Nothing kept, or nothing that can be removed.
  }
}

/** The token the page was last opened with, if it still keeps one. */
export function rememberedToken(stores: Stores): string | null {
  const kept = get(stores.local);
  if (kept) {
    // A copy an earlier page left for this tab would otherwise come back after a sign-out elsewhere.
    remove(stores.session);
    return kept;
  }
  const fromTab = get(stores.session);
  if (fromTab && set(stores.local, fromTab)) remove(stores.session);
  return fromTab;
}

/** Keeps the token for the next time the page opens; if the browser refuses, it lasts as long as the tab. */
export function rememberToken(stores: Stores, token: string): void {
  if (set(stores.local, token)) remove(stores.session);
  else set(stores.session, token);
}

export function forgetToken(stores: Stores): void {
  remove(stores.local);
  remove(stores.session);
}

/** Whether a change another tab of this page made to storage was the token going away (a sign-out there). */
export function tokenForgotten(event: Pick<StorageEvent, 'key' | 'newValue'>): boolean {
  return (event.key === KEY || event.key === null) && event.newValue === null;
}
