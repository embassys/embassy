import { startCloudflareTarget } from './cloudflare.ts';
import { startDockerTarget } from './docker.ts';
import { startNodeTarget } from './node.ts';
import { E2E_TARGETS, resolveTargetId } from './resolve.ts';
import type { E2eTargetId, RunningE2eTarget } from './types.ts';

export function startE2eTarget(id: E2eTargetId = resolveTargetId()): Promise<RunningE2eTarget> {
  if (id === 'node') return startNodeTarget();
  if (id === 'cloudflare') return startCloudflareTarget();
  return startDockerTarget();
}

export { E2E_TARGETS, resolveTargetId };
export type { E2eMockSuite, E2eTargetId, RunningE2eTarget } from './types.ts';
