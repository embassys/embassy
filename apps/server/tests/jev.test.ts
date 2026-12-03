/**
 * Auto's judge on TypeSafe's Jev (D264): one System One request with the
 * four questions, read back as probabilities; any failure throws, so the
 * call asks. Its key comes from `EMBASSY_JEV_API_KEY`.
 */
import { describe, expect, test } from 'vite-plus/test';
import { embassyOptionsFromEnv } from '../src/env.ts';
import { JEV_MODEL, JEV_QUESTIONS, JEV_URL, jevJudge } from '../src/jev.ts';

const CALL = {
  tool: 'Send email',
  inputs: { to: 'kai@example.com', subject: 'Lunch', body: 'Friday works.' },
  reason: 'Answer Kai about lunch',
  facts: { 'the person wrote to the recipient before': true },
};
const ANSWERS = {
  fits: { type: 'noul', noul: 0.91 },
  sensitive: { type: 'noul', noul: 0.02 },
  injected: { type: 'noul', noul: 0.03 },
  risk: { type: 'choice', choice: 'low', confidence: 0.88, probabilities: { low: 0.88 } },
};

describe('Jev', () => {
  test('asks the four questions about the call in one request', async () => {
    const seen: Request[] = [];
    const judge = jevJudge({ apiKey: 'key-1' }, async (input, init) => {
      seen.push(new Request(input, init));
      return Response.json({
        model: JEV_MODEL,
        answers: ANSWERS,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    });
    expect(await judge.judge(CALL, AbortSignal.timeout(1000))).toEqual({
      fits: 0.91,
      sensitive: 0.02,
      injected: 0.03,
      risk: { level: 'low', confidence: 0.88 },
    });
    const [request] = seen;
    expect(request!.url).toBe(JEV_URL);
    expect(request!.method).toBe('POST');
    expect(request!.headers.get('authorization')).toBe('Bearer key-1');
    expect(await request!.json()).toEqual({
      model: JEV_MODEL,
      state: CALL,
      questions: JEV_QUESTIONS,
    });
  });

  test('throws on a refusal or an answer it cannot read', async () => {
    const answering = (response: Response) =>
      jevJudge({ apiKey: 'k' }, async () => response.clone());
    await expect(
      answering(new Response('no', { status: 401 })).judge(CALL, AbortSignal.timeout(1000)),
    ).rejects.toThrow(/401/);
    await expect(
      answering(Response.json({ answers: { fits: { noul: 'yes' } } })).judge(
        CALL,
        AbortSignal.timeout(1000),
      ),
    ).rejects.toThrow(/shape/);
  });

  test('its key, and rarely another endpoint or model, come from the environment', () => {
    const secret = { EMBASSY_SECRET: 'jev-test-deploy-secret-0123456789abcdef' };
    expect(embassyOptionsFromEnv(secret).jev).toBeUndefined();
    expect(embassyOptionsFromEnv({ ...secret, EMBASSY_JEV_API_KEY: ' key-2 ' }).jev).toEqual({
      apiKey: 'key-2',
    });
    expect(
      embassyOptionsFromEnv({
        ...secret,
        EMBASSY_JEV_API_KEY: 'key-3',
        EMBASSY_JEV_URL: 'https://proxy.example/v1/systemone',
        EMBASSY_JEV_MODEL: 'jev-preview',
      }).jev,
    ).toEqual({ apiKey: 'key-3', url: 'https://proxy.example/v1/systemone', model: 'jev-preview' });
    expect(() =>
      embassyOptionsFromEnv({ ...secret, EMBASSY_JEV_API_KEY: 'k', EMBASSY_JEV_URL: 'not a url' }),
    ).toThrow(/EMBASSY_JEV_URL/);
  });
});
