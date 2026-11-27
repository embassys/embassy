/**
 * The most a request body may hold (D130), checked before anything reads it:
 * the limiter, the deployment's routes, Better Auth and every route. A body
 * over it answers 413 `body_too_large`; one sent without `Content-Length` is
 * counted as it arrives and cut off there. The limits follow from the largest
 * valid input, not a deployment's policy: `/mcp` and `/v1` take a tool call
 * or a phone's calendar answer (checked to at most 1.4 MB), and federation a
 * signed call (which its own check holds to 256 KiB). Every other path, such
 * as signing in, registering a client and the pages' forms, takes small JSON.
 */
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { apiError } from './api.ts';

/** The limit on `/mcp`, `/v1` and `/federation`. */
export const MAX_API_BODY = 2 * 1024 * 1024;
/** The limit everywhere else. */
export const MAX_BODY = 64 * 1024;

const API_PATHS = /^\/(mcp|v1|federation)(\/|$)/;

function limited(maxSize: number): MiddlewareHandler {
  return bodyLimit({
    maxSize,
    onError: (c) =>
      apiError(c, 413, 'body_too_large', `the request body is over ${maxSize / 1024} KiB`),
  });
}

/** Refuses a body over the path's limit. */
export function bodySizeLimit(): MiddlewareHandler {
  const api = limited(MAX_API_BODY);
  const other = limited(MAX_BODY);
  return (c, next) => (API_PATHS.test(c.req.path) ? api : other)(c, next);
}
