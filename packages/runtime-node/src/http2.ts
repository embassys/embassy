/**
 * A `fetch` over HTTP/2 (`node:http2`), for Apple's push service, which
 * speaks nothing else (D143). One connection per origin, reused as Apple
 * asks, closed after five idle minutes, before a NAT gateway drops it
 * (350 seconds), and opened again on the next request. Each request gives up
 * after 10 seconds.
 */
import { connect, constants, type ClientHttp2Session } from 'node:http2';

const IDLE_MS = 300_000;
const REQUEST_MS = 10_000;
const sessions = new Map<string, ClientHttp2Session>();

function sessionFor(origin: string): ClientHttp2Session {
  const open = sessions.get(origin);
  if (open && !open.closed && !open.destroyed) return open;
  const session = connect(origin);
  const drop = () => {
    if (sessions.get(origin) === session) sessions.delete(origin);
  };
  session.on('error', drop);
  session.on('close', drop);
  session.on('goaway', drop);
  session.setTimeout(IDLE_MS, () => session.close());
  // An idle connection never keeps the process alive.
  session.unref();
  sessions.set(origin, session);
  return session;
}

export async function http2Fetch(
  input: Request | string | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : null;
  const headers: Record<string, string> = {
    [constants.HTTP2_HEADER_METHOD]: request.method,
    [constants.HTTP2_HEADER_PATH]: url.pathname + url.search,
  };
  request.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return new Promise<Response>((resolve, reject) => {
    const stream = sessionFor(url.origin).request(headers);
    const chunks: Buffer[] = [];
    let status = 0;
    const answered = new Headers();
    stream.setTimeout(REQUEST_MS, () => {
      stream.close(constants.NGHTTP2_CANCEL);
      reject(new Error('http2 request timed out'));
    });
    stream.on('response', (got) => {
      status = Number(got[constants.HTTP2_HEADER_STATUS]);
      for (const [name, value] of Object.entries(got))
        if (!name.startsWith(':') && value !== undefined)
          answered.set(name, Array.isArray(value) ? value.join(', ') : String(value));
    });
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      if (!status) return reject(new Error('http2 stream ended without a response'));
      const empty = status === 204 || status === 304;
      resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers: answered }));
    });
    stream.on('error', reject);
    stream.end(body ?? undefined);
  });
}
