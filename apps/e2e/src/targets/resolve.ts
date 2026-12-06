import type { E2eTargetId } from './types.ts';

export const E2E_TARGETS: readonly E2eTargetId[] = ['node', 'cloudflare', 'docker'];

export function resolveTargetId(raw: string | undefined = process.env.E2E_TARGET): E2eTargetId {
  const value = (raw ?? 'node').trim().toLowerCase();
  if ((E2E_TARGETS as readonly string[]).includes(value)) {
    return value as E2eTargetId;
  }
  throw new Error(`Unknown E2E target "${value}"; expected one of: ${E2E_TARGETS.join(', ')}`);
}
