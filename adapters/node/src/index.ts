/** The program in the Docker image, `server.mjs`: the server, or a one-off command (`./cli.ts`). */
import { command } from './cli.ts';

const result = await command(process.argv.slice(2), process.env, console);
if (result === 'serve') await import('./server.ts');
else process.exitCode = result;
