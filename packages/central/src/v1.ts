/** `embassys-tenant/1`: the protocol Embassys central speaks today. */
import type { Mail } from '@embassys/mail';
import { CentralKeys, verifyCentral } from './central-keys.ts';
import { b64url, utf8 } from './encoding.ts';
import {
  Directory,
  directoryEntry,
  getJson,
  type DirectoryEntry,
  type Fetch,
  type SharedCache,
} from './directory.ts';
import type {
  CentralClient,
  DeviceRegistration,
  Federation,
  InboundVerifier,
  NonceStore,
  PeerClient,
  PeerPins,
  SentMail,
  RelayedPush,
  RelayResult,
  ReportReceipt,
  Versions,
  ServerIdentity,
} from './federation.ts';
import { CentralError } from './federation.ts';
import {
  DEFAULT_AUTH_PATHS,
  PROTOCOL,
  handshakeDocument,
  origin,
  type Tenant,
} from './handshake.ts';
import { keyId, loadPublic } from './keys.ts';
import { sign, SignatureError, verify } from './signing.ts';

export interface V1Options {
  identity: ServerIdentity;
  /** Central's base URL, for example `https://central.embassys.ai`. */
  centralUrl: string;
  nonces: NonceStore;
  fetch?: Fetch;
  /**
   * The owner's Embassys API key (`emb_live_…`) from the tenant portal. Sent as
   * `Authorization: Bearer` beside the signature on every call to central;
   * central's email API refuses calls without it.
   */
  apiKey?: string | null;
  /** Plain HTTP addresses, for local development only. */
  allowHttp?: boolean;
  /** Shares directory lookups and central's keys across the server's instances. */
  cache?: SharedCache | undefined;
  /** Other servers' keys as first seen (D205); left out, the directory's keys are trusted as they are. */
  pins?: PeerPins | undefined;
}

/**
 * `mail` as one of central's email templates and its parameters.
 * Central writes the message in `@embassys/mail`'s wording and sends it as
 * "Embassys via <server name>". `serverName` is the server's display name,
 * which a request to a guest names.
 */
function mailTemplate(
  mail: Mail,
  serverName: string,
): { template: Mail['kind']; params: Record<string, string> } {
  switch (mail.kind) {
    case 'invite':
      return { template: mail.kind, params: { url: mail.url, invited_by: mail.invitedBy } };
    case 'request':
      return {
        template: mail.kind,
        params: {
          url: mail.url,
          requested_by: mail.requestedBy,
          asks: mail.asks,
          ...(mail.askerAddress ? { asker_address: mail.askerAddress } : {}),
          ...(mail.askerAddress && mail.askerServer ? { asker_server: mail.askerServer } : {}),
        },
      };
    case 'guest_request': {
      // A guest's own template (D129). The app links only when the deployment
      // names them on a store central takes; central adds the unsubscribe headers.
      const appStore = storePage(mail.appStoreUrl);
      const playStore = storePage(mail.playStoreUrl);
      return {
        template: mail.kind,
        params: {
          server_name: serverName,
          asker_name: mail.askerName,
          asker_email: mail.askerEmail,
          kind_label: mail.kindLabel,
          open_url: mail.url,
          decline_url: mail.declineUrl,
          unsubscribe_url: mail.unsubscribeUrl,
          ...(appStore ? { app_store_url: appStore } : {}),
          ...(playStore ? { play_store_url: playStore } : {}),
        },
      };
    }
    case 'sign-in-code':
      // The code is the message: central writes the words around it (D191).
      return {
        template: mail.kind,
        params: { url: mail.url, code: mail.code, purpose: mail.purpose },
      };
    case 'settings_changed':
      // What changed as fixed values; central writes the words.
      return {
        template: mail.kind,
        params: {
          url: mail.url,
          ...(mail.acceptsExternal !== undefined
            ? { accepts_external: String(mail.acceptsExternal) }
            : {}),
          ...(mail.signupApproval ? { signup_approval: mail.signupApproval } : {}),
        },
      };
    default:
      return { template: mail.kind, params: { url: mail.url } };
  }
}

/** Where central takes a phone app's store page from (Envoy #347). */
const APP_STORES = new Set(['apps.apple.com', 'testflight.apple.com', 'play.google.com']);

/** A store page central sends, or null for one it would refuse. */
function storePage(url: string | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && APP_STORES.has(parsed.hostname) ? url : null;
}

/** The same message always gets the same key, so a retry is never delivered twice. */
async function idempotencyKey(kind: string, to: string, url: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', utf8.encode(`${kind}\n${to}\n${url}`)),
  );
  return `mail-${kind}-${[...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export async function describe(identity: ServerIdentity): Promise<Tenant> {
  const keys: Record<string, string> = { [identity.signingKey.kid]: identity.signingKey.publicKey };
  for (const publicKey of identity.previousPublicKeys) keys[await keyId(publicKey)] = publicKey;
  return {
    name: identity.name,
    displayName: identity.displayName,
    publicUrl: identity.publicUrl,
    keys,
    acceptsExternal: identity.acceptsExternal,
    features: identity.features,
    softwareVersion: identity.softwareVersion,
    mcpUrl: identity.mcpUrl,
    auth: identity.auth ?? DEFAULT_AUTH_PATHS,
  };
}

/** How long central's versions are kept. */
const VERSIONS_TTL_MS = 60 * 60 * 1000;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

export function embassysTenantV1(options: V1Options): Federation {
  const { identity, nonces, allowHttp = false } = options;
  const fetcher: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const centralUrl = options.centralUrl.replace(/\/+$/, '');
  const directory = new Directory(centralUrl, { fetch: fetcher, cache: options.cache });
  const centralKeys = new CentralKeys(centralUrl, {
    fetch: fetcher,
    allowHttp,
    cache: options.cache,
  });
  const apiKey = options.apiKey || null;
  let versionsCache: { until: number; value: Versions } | null = null;

  async function signed(
    url: string,
    method: string,
    payload?: unknown,
    extra: Record<string, string> = {},
  ): Promise<Response> {
    const body = payload === undefined ? new Uint8Array() : utf8.encode(JSON.stringify(payload));
    const headers = await sign(method, url, body, {
      key: identity.signingKey,
      tenant: identity.name,
    });
    return fetcher(url, {
      method,
      body: payload === undefined ? null : body,
      redirect: 'manual',
      headers: {
        ...headers,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
    });
  }

  async function centralJson(
    method: string,
    path: string,
    payload?: unknown,
    extra: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    const auth: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
    const response = await signed(centralUrl + path, method, payload, { ...auth, ...extra });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    if (!response.ok) {
      // Central answers a refusal as {"error": "<reason>"}.
      const reason = typeof body.error === 'string' ? body.error : 'central_error';
      throw new CentralError(reason, response.status);
    }
    return body;
  }

  const central: CentralClient = {
    async register(input = {}): Promise<DirectoryEntry> {
      return directoryEntry(
        await centralJson('POST', '/v1/tenants', {
          name: identity.name,
          public_url: identity.publicUrl,
          kid: identity.signingKey.kid,
          public_key: identity.signingKey.publicKey,
          contact: input.contact ?? null,
        }),
      );
    },
    async sync(): Promise<DirectoryEntry> {
      return directoryEntry(
        await centralJson('PATCH', `/v1/tenants/${encodeURIComponent(identity.name)}`, {
          public_url: identity.publicUrl,
        }),
      );
    },
    lookup: (name) => directory.tenant(name),
    async versions(): Promise<Versions> {
      const now = Date.now();
      if (versionsCache && versionsCache.until > now) return versionsCache.value;
      const body = (await getJson(fetcher, `${centralUrl}/v1/versions`)) as Record<
        string,
        unknown
      > | null;
      const text = (v: unknown) => (typeof v === 'string' && VERSION.test(v) ? v : null);
      const value = { latest: text(body?.latest), minimum: text(body?.minimum) };
      versionsCache = { until: now + VERSIONS_TTL_MS, value };
      return value;
    },
    async registerDevice(device: DeviceRegistration) {
      const body = await centralJson('POST', '/relay/v1/devices', {
        platform: device.platform,
        app_id: device.appId,
        environment: device.environment,
        token: device.token,
      });
      return { handle: String(body.handle) };
    },
    async forgetDevice(handle: string) {
      await centralJson('DELETE', `/relay/v1/devices/${encodeURIComponent(handle)}`);
    },
    async sendPush(handle: string, push: RelayedPush): Promise<RelayResult> {
      const body = await centralJson('POST', '/relay/v1/send', {
        handle,
        message: {
          id: push.id,
          action: push.action,
          sealed: b64url(push.sealed),
          collapse_id: push.collapseId,
          level: push.level,
          fallback: push.fallback,
          expires_at: push.expiresAt.toISOString(),
        },
      });
      return {
        status: body.status as RelayResult['status'],
        code: typeof body.code === 'number' ? body.code : null,
        reason: typeof body.reason === 'string' ? body.reason : null,
      };
    },
    async sendMail(mail): Promise<SentMail> {
      const send = async (message: Mail) =>
        centralJson(
          'POST',
          '/v1/email/send',
          { ...mailTemplate(message, identity.displayName), to: message.to },
          {
            // A new code is a new message, though it goes to the same page.
            'idempotency-key': await idempotencyKey(
              message.kind,
              message.to,
              message.kind === 'sign-in-code' ? `${message.url}#${message.code}` : message.url,
            ),
          },
        );
      let body: Record<string, unknown>;
      try {
        body = await send(mail);
      } catch (error) {
        // A central that doesn't know who asks yet refuses the request
        // email's address before it counts or keeps anything: the name only.
        if (
          mail.kind !== 'request' ||
          !mail.askerAddress ||
          !(error instanceof CentralError) ||
          error.reason !== 'email_invalid'
        )
          throw error;
        const { askerAddress: _, askerServer: __, ...named } = mail;
        body = await send(named);
      }
      return {
        id: String(body.id),
        status: body.status === 'suppressed' ? 'suppressed' : 'queued',
      };
    },
    async report(report): Promise<ReportReceipt> {
      const body = await centralJson('POST', '/v1/reports', {
        reported: { server: report.server, handle: report.handle },
        category: report.category,
        note: report.note,
        reporter: report.reporter,
        capability: report.capability,
      });
      return {
        id: String(body.id),
        status: body.status === 'duplicate' ? 'duplicate' : 'received',
      };
    },
  };

  const { pins } = options;
  const peers: PeerClient = {
    async call(tenant, path, init) {
      const entry = await directory.tenant(tenant);
      if (!entry || entry.status !== 'active') throw new CentralError('tenant_unavailable', 404);
      // A server whose listed keys are none of those pinned is not sent anything (D205).
      if (pins && !(await pins.listed(tenant, entry.tenant.keys)))
        throw new CentralError('server_key_changed', 409);
      const base = origin(entry.tenant.publicUrl, { allowHttp });
      const response = await signed(base + path, init.method, init.body);
      return pins
        ? checkedAnswer(tenant, entry.tenant.keys, base + path, init.method, response)
        : response;
    },
  };

  /**
   * The answer to a call, once it is known to be the server's (D205): signed
   * with a key it lists that is pinned, or pinned now; unsigned only from a
   * server that never signed one.
   */
  async function checkedAnswer(
    tenant: string,
    keys: Readonly<Record<string, string>>,
    target: string,
    method: string,
    response: Response,
  ): Promise<Response> {
    const body = new Uint8Array(await response.arrayBuffer());
    const answer = () => new Response(body, { status: response.status, headers: response.headers });
    if (!response.headers.has('signature-input')) {
      if (await pins!.signs(tenant)) throw new CentralError('answer_unsigned', 502);
      return answer();
    }
    let by;
    try {
      by = await verify(method, target, response.headers, body, {
        lookup: async (signer, kid) =>
          signer === tenant && keys[kid] ? loadPublic(keys[kid]) : null,
        remember: (keyid, nonce, ttl) => nonces.remember(`answer:${keyid}`, nonce, ttl),
      });
    } catch {
      throw new CentralError('answer_invalid', 502);
    }
    if (!(await pins!.check(tenant, by.kid, keys[by.kid]!)))
      throw new CentralError('server_key_changed', 409);
    await pins!.signed(tenant);
    return answer();
  }

  const inbound: InboundVerifier = {
    async verify(request, body) {
      const url = new URL(request.url);
      // Rebuild the target from our own public address, so a proxy can't alter what was signed.
      const target = identity.publicUrl + url.pathname + url.search;
      const by = await verify(request.method, target, request.headers, body, {
        lookup: (tenant, kid) => directory.key(tenant, kid),
        remember: (keyid, nonce, ttl) => nonces.remember(keyid, nonce, ttl),
      });
      // Only once the signature holds, so nobody can pin or refuse a key for another server.
      if (pins) {
        const entry = await directory.tenant(by.tenant);
        const publicKey = entry?.tenant.keys[by.kid];
        if (!publicKey || !(await pins.check(by.tenant, by.kid, publicKey)))
          throw new SignatureError('key_changed');
      }
      return by;
    },
    async signAnswer(request, body) {
      const url = new URL(request.url);
      return sign(request.method, identity.publicUrl + url.pathname + url.search, body, {
        key: identity.signingKey,
        tenant: identity.name,
      });
    },
    async verifyCentral(request, body) {
      const url = new URL(request.url);
      // The signature covers the full target, so a call central signed for another tenant fails here.
      const target = identity.publicUrl + url.pathname + url.search;
      return verifyCentral(request.method, target, request.headers, body, {
        keys: centralKeys,
        remember: (keyid, nonce, ttl) => nonces.remember(keyid, nonce, ttl),
      });
    },
  };

  return {
    protocol: PROTOCOL,
    handshake: async () => handshakeDocument(await describe(identity)),
    central,
    peers,
    inbound,
  };
}
