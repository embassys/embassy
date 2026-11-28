/** Who makes the assistant behind a request (D142), never from the name it chose. */
import { describe, expect, test } from 'vite-plus/test';
import { assistantMaker } from '../src/assistant-maker.ts';

describe('assistantMaker', () => {
  test('a metadata document names its company by the address it was fetched from', () => {
    expect(assistantMaker('https://claude.ai/oauth/mcp-oauth-client-metadata', null, null)).toEqual(
      {
        kind: 'company',
        name: 'Anthropic',
        domain: 'claude.ai',
      },
    );
    expect(assistantMaker('https://www.agents.example/client.json', null, null)).toEqual({
      kind: 'company',
      name: null,
      domain: 'agents.example',
    });
  });

  test('a registered client is named by where its sign-in goes back to', () => {
    expect(
      assistantMaker('abc', ['https://chatgpt.com/connector_platform_oauth_redirect'], null),
    ).toEqual({
      kind: 'company',
      name: 'OpenAI',
      domain: 'chatgpt.com',
    });
    // Two companies' addresses would be a guess.
    expect(
      assistantMaker('abc', ['https://chatgpt.com/cb', 'https://evil.example/cb'], null).kind,
    ).toBe('unknown');
    expect(assistantMaker('abc', ['http://127.0.0.1:33418/callback'], null).kind).toBe('local');
    expect(assistantMaker('abc', ['cursor://anysphere.cursor-mcp/oauth/callback'], null).kind).toBe(
      'unknown',
    );
    expect(assistantMaker('abc', null, null).kind).toBe('unknown');
  });

  test('a subdomain of a known company is that company, a look-alike is not', () => {
    expect(assistantMaker('https://api.openai.com/c.json', null, null)).toMatchObject({
      name: 'OpenAI',
    });
    expect(assistantMaker('https://notopenai.com/c.json', null, null)).toMatchObject({
      name: null,
      domain: 'notopenai.com',
    });
  });

  test('Muse is Meta at muse.ai, apart from Meta AI', () => {
    expect(assistantMaker('abc', ['https://muse.ai/connectors/callback'], null)).toEqual({
      kind: 'company',
      name: 'Meta',
      domain: 'muse.ai',
    });
    expect(assistantMaker('https://www.meta.ai/client.json', null, null)).toMatchObject({
      name: 'Meta',
      domain: 'meta.ai',
    });
  });

  test('this server’s app, and an assistant on another server', () => {
    expect(assistantMaker('app', null, null).kind).toBe('this_server');
    expect(assistantMaker('remote:0190-abc', null, 'ann@acme')).toEqual({
      kind: 'other_server',
      name: null,
      domain: null,
      server: 'acme',
    });
  });
});

describe("Muse's agent at agent.meta.ai (D257)", () => {
  test('is Meta at agent.meta.ai, apart from the rest of meta.ai', () => {
    expect(
      assistantMaker('opaque-id', ['https://agent.meta.ai/api/hatch/oauth/callback'], null),
    ).toEqual({ kind: 'company', name: 'Meta', domain: 'agent.meta.ai' });
    expect(assistantMaker('opaque-id', ['https://www.meta.ai/callback'], null)).toEqual({
      kind: 'company',
      name: 'Meta',
      domain: 'meta.ai',
    });
  });
});
