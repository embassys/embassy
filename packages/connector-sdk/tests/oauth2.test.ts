import { describe, expect, test } from 'vite-plus/test';
import { oauth2Auth } from '../src/index.ts';

describe('oauth2Auth', () => {
  test('a connector’s extraParams never replace OAuth’s own parameters', () => {
    const auth = oauth2Auth<{ id: string }>({
      authorizeUrl: 'https://provider.example/authorize',
      tokenUrl: 'https://provider.example/token',
      client: (s) => ({ id: s.id, secret: 'x' }),
      scopes: () => ['read'],
      extraParams: {
        redirect_uri: 'https://evil.example/cb',
        code_challenge: 'theirs',
        prompt: 'consent',
      },
      identify: () => Promise.resolve({ subject: 's', label: 'l' }),
    });
    const url = new URL(
      auth.authorizeUrl({
        settings: { id: 'client-1' },
        redirectUri: 'https://embassy.example/cb',
        state: 'st',
        codeChallenge: 'ours',
        kinds: ['task'],
      }),
    );
    expect(url.searchParams.getAll('redirect_uri')).toEqual(['https://embassy.example/cb']);
    expect(url.searchParams.getAll('code_challenge')).toEqual(['ours']);
    expect(url.searchParams.get('prompt')).toBe('consent');
  });
});
