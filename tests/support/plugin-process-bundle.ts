import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext {
    /** What the process of a plugin runs in the tests. */
    pluginProcessEntry: string;
  }
}

/**
 * Compiles what runs in the process of a plugin, because Node.js cannot run the sources that the tests use. Vitest puts
 * `child-entry.ts` of this directory in the place of the one of the server.
 */
export default async function setup(project: TestProject): Promise<() => void> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'trickstarr-child-')));
  const outfile = join(directory, 'child-main.mjs');
  await build({
    entryPoints: [
      fileURLToPath(
        new URL(
          '../../apps/server/src/infrastructure/plugin-process/child-main.ts',
          import.meta.url,
        ),
      ),
    ],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'warning',
  });
  project.provide('pluginProcessEntry', outfile);
  return () => {
    rmSync(directory, { recursive: true, force: true });
  };
}
