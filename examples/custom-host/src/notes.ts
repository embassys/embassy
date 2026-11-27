/**
 * A toy connector, Acme Notes, as a plugin (D109): one kind of data, one
 * tool, OAuth with the workspace's API key, and the admin's setup guide.
 */
import {
  defineCapability,
  defineConnector,
  defineConnectorPlugin,
  defineKind,
  oauth2Auth,
  secret,
  type RunContext,
} from '@embassys/connector-sdk';
import * as z from 'zod';

const API = 'https://api.notes.example';

const note = defineKind({
  id: 'note',
  label: 'Note',
  record: z.object({ id: z.string(), title: z.string(), body: z.string().nullable() }),
});

const settings = z.object({ workspace: z.string().min(1), apiKey: secret(z.string().min(8)) });
type Settings = z.infer<typeof settings>;

const searchNotes = defineCapability({
  id: 'notes.search',
  toolName: 'read_notes',
  kind: 'note',
  effect: 'read',
  title: 'Read notes',
  description: 'Finds the owner’s notes whose text contains the query.',
  input: z.object({ query: z.string().max(200) }),
  output: z.object({ notes: z.array(note.record) }),
  list: { records: 'notes', orderBy: 'title' },
  approval: { rule: { match: 'exact' }, asks: 'wants to read your notes', purpose: 'Read notes' },
  run: (context: RunContext<Settings>, input) =>
    context.http.json(`${API}/search`, {
      query: { q: input.query },
      schema: z.object({ notes: z.array(note.record) }),
    }),
});

export const notesPlugin = defineConnectorPlugin({
  connector: defineConnector({
    id: 'notes',
    displayName: 'Acme Notes',
    kinds: ['note'],
    defines: [note],
    settings,
    auth: oauth2Auth<Settings>({
      authorizeUrl: `${API}/oauth/authorize`,
      tokenUrl: `${API}/oauth/token`,
      client: (s) => ({ id: s.workspace, secret: s.apiKey }),
      scopes: () => ['notes.read'],
      identify: async (http) => {
        const me = await http.json(`${API}/me`, {
          schema: z.object({ id: z.string(), email: z.string() }),
        });
        return { subject: me.id, label: me.email };
      },
    }),
    capabilities: [searchNotes],
  }),
  setupGuide: {
    intro: ['Make an API key in Acme Notes, then paste it here.'],
    steps: [{ id: 'key', title: 'Make an API key', text: ['Settings, API, New key.'] }],
    fields: [
      { name: 'workspace', label: 'Workspace', step: 'key' },
      { name: 'apiKey', label: 'API key' },
    ],
    noun: 'API key',
    afterwards: [],
    check: { capability: 'notes.search', input: { query: 'hello' } },
  },
  // Its settings from EMBASSY_NOTES_WORKSPACE and EMBASSY_NOTES_API_KEY on a headless server.
  env: 'EMBASSY_NOTES_',
  clientContract: {
    services: { note: { slug: 'acme_notes', name: 'Acme Notes' } },
    capabilities: { 'notes.search': { template: { ref: 'notes.search@1', name: 'Read notes' } } },
  },
});
