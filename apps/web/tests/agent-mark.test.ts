// An agent's mark: Claude, ChatGPT or Muse from who the agent is (its maker or
// its client ID's host), never from the name it chose; any other agent keeps its face.
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { test } from 'vite-plus/test';
import { AgentFace, brandAt, brandOfClient, brandOfMaker } from '../app/ui/agentMark';

test('the brand comes from the host, a subdomain included', () => {
  assert.equal(brandAt('claude.ai'), 'claude');
  assert.equal(brandAt('api.anthropic.com'), 'claude');
  assert.equal(brandAt('chatgpt.com'), 'chatgpt');
  assert.equal(brandAt('muse.ai'), 'muse');
  assert.equal(brandAt('www.muse.ai'), 'muse');
  assert.equal(brandAt('meta.ai'), null);
  assert.equal(brandAt('notclaude.ai'), null);
  assert.equal(brandAt('claude.ai.example.com'), null);
});

test("your own agent by its client ID, a request's by its maker", () => {
  assert.equal(brandOfClient('https://claude.ai/oauth/mcp-oauth-client-metadata'), 'claude');
  assert.equal(brandOfClient('https://chatgpt.com/connector_platform_oauth'), 'chatgpt');
  assert.equal(brandOfClient('b9c1f0e2-opaque'), null);
  assert.equal(brandOfMaker({ kind: 'company', name: 'OpenAI', domain: 'openai.com' }), 'chatgpt');
  assert.equal(
    brandOfMaker({ kind: 'company', name: 'Anthropic', domain: 'example.net' }),
    'claude',
  );
  assert.equal(brandOfMaker({ kind: 'company', name: 'Meta', domain: 'muse.ai' }), 'muse');
  // Meta's name alone is no brand: Meta AI is Meta's too.
  assert.equal(brandOfMaker({ kind: 'company', name: 'Meta', domain: 'meta.ai' }), null);
  assert.equal(brandOfMaker({ kind: 'local', name: null, domain: null }), null);
});

test('a branded agent draws its mark; any other its face', () => {
  assert.match(
    renderToStaticMarkup(createElement(AgentFace, { brand: 'claude', color: '#000' })),
    /data-agent-mark="claude"/,
  );
  assert.match(
    renderToStaticMarkup(createElement(AgentFace, { brand: null, color: '#000' })),
    /class="agent /,
  );
});

test("Muse's gradient is each face's own, as ids are page-wide", () => {
  const two = renderToStaticMarkup(
    createElement(
      'div',
      null,
      createElement(AgentFace, { brand: 'muse', color: '#000' }),
      createElement(AgentFace, { brand: 'muse', color: '#000' }),
    ),
  );
  const ids = [...two.matchAll(/linearGradient id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  for (const id of ids) assert.match(two, new RegExp(`fill="url\\(#${id}\\)"`));
});
