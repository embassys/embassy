import { describe, expect, test } from 'vite-plus/test';
import { sameRedirect } from '../src/remembered-consent.ts';

describe('sameRedirect', () => {
  test('a redirect URI matches only the one allowed', () => {
    const claude = 'https://claude.ai/api/mcp/auth_callback';
    expect(sameRedirect(claude, claude)).toBe(true);
    expect(sameRedirect(claude, 'https://claude.ai/api/mcp/other')).toBe(false);
    expect(sameRedirect(claude, 'https://evil.example/api/mcp/auth_callback')).toBe(false);
    // A consent from before redirect URIs were recorded asks once more.
    expect(sameRedirect(null, claude)).toBe(false);
    expect(sameRedirect(undefined, claude)).toBe(false);
  });

  test('an app on the person’s computer matches on any loopback port and host', () => {
    expect(sameRedirect('http://127.0.0.1:53682/callback', 'http://127.0.0.1:61001/callback')).toBe(
      true,
    );
    expect(sameRedirect('http://localhost:53682/callback', 'http://[::1]:8080/callback')).toBe(
      true,
    );
    expect(sameRedirect('http://127.0.0.1:53682/callback', 'http://127.0.0.1:53682/other')).toBe(
      false,
    );
    expect(sameRedirect('http://127.0.0.1:1/cb?a=1', 'http://127.0.0.1:2/cb?a=2')).toBe(false);
    // Only plain http on loopback: other hosts and https keep their port.
    expect(sameRedirect('https://localhost:1/cb', 'https://localhost:2/cb')).toBe(false);
    expect(sameRedirect('http://example.com:1/cb', 'http://example.com:2/cb')).toBe(false);
  });
});
