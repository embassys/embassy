import { describe, expect, test } from 'vite-plus/test';
import { clearBrowserStorage, JOIN_KEY } from '../app/browser-storage';

/** A Web Storage of the page, in memory. */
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
    this.items.set(key, String(value));
  }
}

describe('signing out (D228)', () => {
  test('empties sessionStorage and localStorage', () => {
    const session = new MemoryStorage();
    const local = new MemoryStorage();
    session.setItem('embassy.sign-in.email', 'ada@example.com');
    session.setItem('embassy.server-session:https://other.example', '{"token":"t"}');
    local.setItem('embassy.guide', '{}');
    local.setItem('aws_waf_token_challenge_attempts', '1');
    clearBrowserStorage({ stores: [session, local] });
    expect(session.length).toBe(0);
    expect(local.length).toBe(0);
  });

  test('keeps only the ask to join as a device, which is no sign-in', () => {
    const local = new MemoryStorage();
    local.setItem(JOIN_KEY, 'credential-id');
    local.setItem('anything', 'else');
    clearBrowserStorage({ stores: [local] });
    expect(local.length).toBe(1);
    expect(local.getItem(JOIN_KEY)).toBe('credential-id');
  });

  test('passes over a storage the browser refuses', () => {
    const refusing = new MemoryStorage();
    refusing.clear = () => {
      throw new Error('SecurityError');
    };
    const local = new MemoryStorage();
    local.setItem('x', 'y');
    expect(() => clearBrowserStorage({ stores: [refusing, local] })).not.toThrow();
    expect(local.length).toBe(0);
  });

  test('clears the page’s own storages when given none', () => {
    const page = globalThis as { sessionStorage: Storage; localStorage: Storage };
    // Saved without reading them: Node warns when its own localStorage is read.
    const saved = (['sessionStorage', 'localStorage'] as const).map(
      (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
    );
    for (const [name] of saved)
      Object.defineProperty(globalThis, name, {
        value: new MemoryStorage(),
        configurable: true,
        writable: true,
      });
    try {
      page.sessionStorage.setItem('a', '1');
      page.localStorage.setItem('b', '2');
      clearBrowserStorage();
      expect(page.sessionStorage.length).toBe(0);
      expect(page.localStorage.length).toBe(0);
    } finally {
      for (const [name, descriptor] of saved)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete (globalThis as Record<string, unknown>)[name];
    }
  });
});
