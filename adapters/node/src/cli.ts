/**
 * The commands of the program in the Docker image, `server.mjs`. With no
 * argument it is the server (`./server.ts`). The one-off commands share the
 * bundle, for hosts that run them in their own containers (the AWS ECS
 * target, D63):
 *
 *   node server.mjs setup-database   migrate as the owner and prepare the server's role
 *   node server.mjs run-jobs         call /jobs/run once
 *   node server.mjs paused-services, pause-service <slug> [reason], resume-service <slug>
 *                                    pause a service while the server runs (D77)
 */
import { callJobsUrl, services, setupDatabase } from '@embassys/runtime-node';

type Env = Record<string, string | undefined>;

export interface Output {
  log(line: string): void;
  error(line: string): void;
}

async function once(task: () => Promise<string>, out: Output): Promise<number> {
  try {
    out.log(await task());
    return 0;
  } catch (error) {
    // The message names what to fix, never a value.
    out.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/**
 * Runs the command `args` names and returns its exit code, or `'serve'`
 * when there is none and the program is the server.
 */
export async function command(args: string[], env: Env, out: Output): Promise<number | 'serve'> {
  const [name, ...rest] = args;
  if (name === undefined) return 'serve';
  if (name === 'setup-database') return once(() => setupDatabase(env), out);
  if (name === 'run-jobs') return once(() => callJobsUrl(env), out);
  if (name === 'paused-services' || name === 'pause-service' || name === 'resume-service')
    return once(() => services(name, rest, env), out);
  out.error(
    `Unknown command ${JSON.stringify(name)}: use setup-database, run-jobs, paused-services, pause-service, resume-service or none.`,
  );
  return 2;
}
