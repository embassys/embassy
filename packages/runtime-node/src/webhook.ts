/**
 * MCP event webhooks from Node (D60): built on `checkedLookup` and `publicFetch`
 * so the name is resolved once, every address must be public, and the socket
 * connects only to the checked address (keeping the name for TLS and `Host`).
 */
import { fetchWebhook, type PostWebhook } from '@embassys/server';
import { publicLookup } from './lookup.ts';
import { publicFetch } from './public-fetch.ts';

export { publicLookup };

export const postWebhook: PostWebhook = fetchWebhook(publicFetch);
