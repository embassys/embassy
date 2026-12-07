import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

const REPO = fileURLToPath(new URL('../../..', import.meta.url));

function repoUrl(relative: string): URL {
  return new URL(`../../../${relative}`, import.meta.url);
}

async function readRepoFile(relative: string): Promise<string> {
  return readFile(repoUrl(relative), 'utf8');
}

describe('CI workflows and split check script', () => {
  it('keeps check.yml secret-free and runs check, builds, and hermetic e2e gates', async () => {
    const checkYml = await readRepoFile('.github/workflows/check.yml');
    expect(checkYml).not.toMatch(/\bsecrets\./);
    expect(checkYml).toContain('pnpm audit --audit-level high');
    expect(checkYml).toContain('pnpm exec vp check');
    expect(checkYml).toContain('pnpm exec vp test');
    expect(checkYml).toContain('bash scripts/check.sh --builds');
    expect(checkYml).toContain('pnpm e2e --target node --trace');
    expect(checkYml).toContain('pnpm e2e --target cloudflare');
    expect(checkYml).toContain('pnpm e2e --target docker');
    expect(checkYml).toContain('bash deploy/aws-ecs/local/check.sh');
    expect(checkYml).toContain('vars.CHECK_RUNNER');
    expect(checkYml).toContain('test-results/e2e/');
  });

  it('keeps e2e-live.yml private, non-overlapping, and wired with reap and summary', async () => {
    if (!existsSync(repoUrl('.public-ignore'))) {
      // Published public copy: private workflow must not be exported.
      expect(existsSync(repoUrl('.github/workflows/e2e-live.yml'))).toBe(false);
      return;
    }

    const [liveYml, publicIgnore] = await Promise.all([
      readRepoFile('.github/workflows/e2e-live.yml'),
      readRepoFile('.public-ignore'),
    ]);

    expect(publicIgnore).toContain('.github/workflows/e2e-live.yml');
    expect(liveYml).toContain('cancel-in-progress: false');
    expect(liveYml).toContain("vars.LIVE_E2E_ENABLED == 'true'");
    expect(liveYml).toContain('environment: live-e2e');
    expect(liveYml).toContain('pnpm e2e:live');
    expect(liveYml).toContain('pnpm --filter @embassys/live reap');
    expect(liveYml).toContain('GITHUB_STEP_SUMMARY');
    expect(liveYml).toContain('LIVE_GOOGLE_SERVICE_ACCOUNT_JSON');
    expect(liveYml).toContain('LIVE_MICROSOFT_TENANT');
    expect(liveYml).toContain('LIVE_TODOIST_TOKEN_FILE');
    expect(liveYml).toContain('1password/install-cli-action@v4');
    expect(liveYml).toContain('1password/load-secrets-action@v5');
    expect(liveYml).toContain('LIVE_CENTRAL_API_KEY');
    expect(liveYml).not.toContain('CF_KV');
  });

  it('exposes --fast, --builds, --e2e, and --live flags on scripts/check.sh', () => {
    const help = execFileSync('bash', ['scripts/check.sh', '--help'], {
      cwd: REPO,
      encoding: 'utf8',
    });
    expect(help).toContain('--fast');
    expect(help).toContain('--builds');
    expect(help).toContain('--e2e');
    expect(help).toContain('--live');

    let status = 0;
    try {
      execFileSync('bash', ['scripts/check.sh', '--not-a-real-flag'], {
        cwd: REPO,
        stdio: 'pipe',
      });
    } catch (error) {
      status = (error as { status?: number }).status ?? 1;
    }
    expect(status).toBe(2);
  });
});
