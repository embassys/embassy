/**
 * Google CASA AL1 6.6.1: signing out empties the browser's storage (D228),
 * pinned so a change that leaves something behind fails naming the test case.
 */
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

describe('CASA 6.6.1 browser storage cleared at logout', () => {
  test('sign-out empties sessionStorage and localStorage, but for embassy.join', () => {
    expect(JOIN_KEY, 'CASA 6.6.1: the one key kept').toBe('embassy.join');
    const session = new MemoryStorage();
    const local = new MemoryStorage();
    session.setItem('embassy.sign-in.email', 'ada@example.com');
    session.setItem('embassy.server-session:https://other.example.com', '{"token":"t"}');
    session.setItem('embassy.developer-draft', '{}');
    local.setItem('embassy.guide', '{}');
    local.setItem('aws_waf_token_challenge_attempts', '1');
    local.setItem(JOIN_KEY, 'credential-id');
    clearBrowserStorage({ stores: [session, local], leaving: false });
    expect(session.length, 'CASA 6.6.1: sessionStorage left').toBe(0);
    expect(local.length, 'CASA 6.6.1: localStorage keeps only embassy.join').toBe(1);
    expect(local.getItem(JOIN_KEY)).toBe('credential-id');
  });
});
