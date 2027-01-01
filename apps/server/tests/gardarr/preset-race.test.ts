import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeLogger } from '@trickstarr/provider-testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPresetFile, PRESETS_FILE } from '../../src/infrastructure/gardarr/preset-file.js';

// A reader that opens the file just before another one takes its place. The kernel then names the old one, which looks
// like a file that was moved.

const race = vi.hoisted(() => ({ left: 0, reads: 0 }));
vi.mock(import('../../src/infrastructure/plugins/confined-file.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    readCanonicalFile: async (...of) => {
      race.reads += 1;
      if (race.left > 0 && of[0].endsWith(PRESETS_FILE)) {
        race.left -= 1;
        throw new actual.FileProblem('UNSAFE_PATH', 'moved');
      }
      return actual.readCanonicalFile(...of);
    },
  };
});

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'trickstarr-preset-race-')));
  writeFileSync(join(root, PRESETS_FILE), JSON.stringify({ schemaVersion: 1, presets: [] }));
  race.reads = 0;
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
const read = () =>
  createPresetFile({ root, ownership: undefined, logger: createFakeLogger() }).read();

it('reads the file again if it was replaced in the meantime', async () => {
  race.left = 2;
  await expect(read()).resolves.toMatchObject({ condition: 'ready' });
});

it('does not try for ever', async () => {
  race.left = Number.POSITIVE_INFINITY;
  await expect(read()).resolves.toMatchObject({ condition: 'damaged' });
  // Five times, and once for the copy.
  expect(race.reads).toBe(6);
});
