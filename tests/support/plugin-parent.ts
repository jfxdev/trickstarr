import { readFileSync } from 'node:fs';
import type { ProviderContext } from '@trickstarr/sdk';
import { PROCESS_LIMITS } from '../../apps/server/src/infrastructure/plugin-process/limits.js';
import { supervisePlugin } from '../../apps/server/src/infrastructure/plugin-process/plugin-process.js';

/*
 * A server reduced to one plugin, for tests that kill it. Prints the ID of the plugin's process, and leaves the plugin in
 * whatever its `search` does.
 */

const silent = () => undefined;
const logger = { debug: silent, info: silent, warn: silent, error: silent };
const context = {
  config: {},
  signal: new AbortController().signal,
  deadline: Date.now() + 60_000,
  clock: { now: () => Date.now() },
  logger,
  scraper: {},
} as unknown as ProviderContext;

const plugin = supervisePlugin({
  id: 'sample',
  artifact: readFileSync(process.argv[2] ?? ''),
  reload: () => Promise.reject(new Error('not used')),
  logger,
  limits: PROCESS_LIMITS,
});
const provider = (await plugin.load()) as Record<
  'search' | 'health',
  (...args: unknown[]) => Promise<unknown>
>;
process.stdout.write(`${String(await provider.health(context))}\n`);
provider.search({}, context).catch(silent);
setInterval(silent, 1000);
