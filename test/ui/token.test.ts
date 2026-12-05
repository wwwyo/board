import { describe, expect, test } from 'bun:test';

import { forgetToken, rememberedToken, rememberToken, type Stores, tokenForgotten } from '../../src/ui/token.ts';

class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  clear() {
    this.items.clear();
  }
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
}

/** A storage the browser refuses, as in a private window with site data blocked. */
class RefusingStorage extends MemoryStorage {
  override getItem(): string | null {
    throw new Error('SecurityError');
  }
  override setItem() {
    throw new Error('QuotaExceededError');
  }
}

function stores(local: Storage | undefined = new MemoryStorage()): Stores {
  return { local, session: new MemoryStorage() };
}

describe('the remembered token', () => {
  test('outlasts the tab: a new tab of the same browser finds it', () => {
    const local = new MemoryStorage();
    rememberToken(stores(local), 'tok');
    expect(rememberedToken(stores(local))).toBe('tok');
  });

  test('is gone after signing out', () => {
    const both = stores();
    rememberToken(both, 'tok');
    forgetToken(both);
    expect(rememberedToken(both)).toBeNull();
  });

  test('a newer token replaces the older one', () => {
    const both = stores();
    rememberToken(both, 'old');
    rememberToken(both, 'new');
    expect(rememberedToken(both)).toBe('new');
  });

  test('a token an earlier page kept for its tab moves to the browser', () => {
    const both = stores();
    both.session?.setItem('board.token', 'tok');
    expect(rememberedToken(both)).toBe('tok');
    expect(both.local?.getItem('board.token')).toBe('tok');
    expect(both.session?.getItem('board.token')).toBeNull();
  });

  test('a leftover copy for the tab goes once the browser keeps one, so a sign-out elsewhere is final', () => {
    const local = new MemoryStorage();
    const tab = stores(local);
    tab.session?.setItem('board.token', 'old');
    local.setItem('board.token', 'tok');
    expect(rememberedToken(tab)).toBe('tok');
    local.removeItem('board.token');
    expect(rememberedToken(tab)).toBeNull();
  });

  test('lasts as long as the tab when the browser refuses to keep it', () => {
    const both = stores(new RefusingStorage());
    rememberToken(both, 'tok');
    expect(rememberedToken(both)).toBe('tok');
    forgetToken(both);
    expect(rememberedToken(both)).toBeNull();
  });

  test('is never kept when the browser has no storage at all', () => {
    const none: Stores = { local: undefined, session: undefined };
    rememberToken(none, 'tok');
    expect(rememberedToken(none)).toBeNull();
  });
});

describe('a sign-out in another tab', () => {
  test('is the token key going away, or all of storage being cleared', () => {
    expect(tokenForgotten({ key: 'board.token', newValue: null })).toBe(true);
    expect(tokenForgotten({ key: null, newValue: null })).toBe(true);
    expect(tokenForgotten({ key: 'board.token', newValue: 'tok' })).toBe(false);
    expect(tokenForgotten({ key: 'other', newValue: null })).toBe(false);
  });
});
