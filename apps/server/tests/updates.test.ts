/** Whether a server must update, may, or is current (D147), and where Update now goes (D179). */
import { describe, expect, test } from 'vite-plus/test';
import { embassyOptionsFromEnv } from '../src/env.ts';
import { compareVersions, updateState } from '../src/routes/admin/server.ts';
import { copyUpdate, githubRepository } from '../src/update-link.ts';

describe('updates (D147)', () => {
  test('versions compare by number, part by part', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.5.1', '0.6.0')).toBeLessThan(0);
  });

  test('below the minimum is required, behind the latest available, else current', () => {
    expect(updateState('0.5.0', '0.8.0', '0.5.1')).toBe('required');
    expect(updateState('0.6.0', '0.8.0', '0.5.1')).toBe('available');
    expect(updateState('0.8.0', '0.8.0', '0.5.1')).toBe('current');
    expect(updateState('0.9.0', '0.8.0', null)).toBe('current');
    expect(updateState('0.8.0', null, null)).toBe('unknown');
    // A minimum alone still says what is required.
    expect(updateState('0.4.0', null, '0.5.1')).toBe('required');
  });
});

describe('Update now (D179)', () => {
  test("a copy's address in any of git's forms names it, never a credential", () => {
    for (const address of [
      'ada/embassy',
      'https://github.com/ada/embassy',
      'https://github.com/ada/embassy.git',
      'https://x-access-token:ghs_secret@github.com/ada/embassy.git',
      'git@github.com:ada/embassy.git',
      'ssh://git@github.com/ada/embassy',
    ])
      expect(githubRepository(address)).toBe('ada/embassy');
    for (const address of [
      '',
      undefined,
      'https://gitlab.com/ada/embassy',
      'https://github.com.example/ada/embassy',
      'https://github.com/ada',
    ])
      expect(githubRepository(address)).toBeNull();
  });

  test("a copy's button opens its Update Embassy workflow; Embassy's own repository has none", () => {
    expect(copyUpdate('https://github.com/ada/embassy')).toEqual({
      url: 'https://github.com/ada/embassy/actions/workflows/update.yml',
      steps: expect.stringContaining('Run workflow'),
    });
    expect(copyUpdate('https://github.com/embassys/embassy.git')).toBeNull();
    expect(copyUpdate(null)).toBeNull();
  });

  test('EMBASSY_UPDATE_URL and EMBASSY_UPDATE_STEPS name the page from the environment', () => {
    const secret = { EMBASSY_SECRET: 'update-test-deploy-secret-0123456789abcdef' };
    expect(embassyOptionsFromEnv(secret).update).toBeUndefined();
    expect(
      embassyOptionsFromEnv({
        ...secret,
        EMBASSY_UPDATE_URL: 'https://example.com/update',
        EMBASSY_UPDATE_STEPS: 'Press Update.',
      }).update,
    ).toEqual({ url: 'https://example.com/update', steps: 'Press Update.' });
    expect(
      embassyOptionsFromEnv({ ...secret, EMBASSY_UPDATE_URL: 'https://example.com/u' }).update
        ?.steps,
    ).toBeTruthy();
    expect(() =>
      embassyOptionsFromEnv({ ...secret, EMBASSY_UPDATE_URL: 'http://example.com/update' }),
    ).toThrow(/EMBASSY_UPDATE_URL/);
  });
});
