import { connectorHttp, type Fetch } from '@embassys/connector-sdk';
import { describe, expect, test } from 'vite-plus/test';
import { googleError } from '../src/api.ts';
import { setup } from '../src/setup.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fake Google answering every call with this. */
const answers = (reply: Response) => ({ fetch: (async () => reply.clone()) as Fetch });
const googleJson = (fetch: Fetch, url: string) =>
  connectorHttp({ fetch, mapError: googleError }).json(url);

const URL_ = 'https://www.googleapis.com/x';

describe("Google's errors", () => {
  test("an API not on in the server's project is the admin's setup, not the owner's consent", async () => {
    // What the Docs API answers when it is not turned on, as seen on a real server.
    const disabled = answers(
      json(
        {
          error: {
            code: 403,
            message: 'Google Docs API has not been used in project 1 before or it is disabled.',
            status: 'PERMISSION_DENIED',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'SERVICE_DISABLED',
                domain: 'googleapis.com',
                metadata: { service: 'docs.googleapis.com', consumer: 'projects/1' },
              },
            ],
          },
        },
        403,
      ),
    );
    await expect(googleJson(disabled.fetch, URL_)).rejects.toMatchObject({
      reason: 'provider_configuration_error',
      detail: '403 PERMISSION_DENIED,SERVICE_DISABLED docs.googleapis.com',
    });
    // The admin's Google guide points at the step that turns it on.
    expect(
      setup.diagnose?.({
        reason: 'provider_configuration_error',
        detail: '403 PERMISSION_DENIED,SERVICE_DISABLED docs.googleapis.com',
      })?.step,
    ).toBe('docs-api');
    const scope = answers(
      json(
        {
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }],
          },
        },
        403,
      ),
    );
    await expect(googleJson(scope.fetch, URL_)).rejects.toMatchObject({
      reason: 'insufficient_scope',
    });
  });
});
