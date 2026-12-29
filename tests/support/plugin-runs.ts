import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'trickstarr-runs-')));
const file = join(directory, 'runs');
writeFileSync(file, '');
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

/**
 * Code for the start of a synthetic plugin that records that it ran, so that tests can prove that one did not. In a file,
 * because a plugin has a process of its own and shares no memory with the test.
 */
export const recordRun = (label: string): string =>
  `import { appendFileSync as recordRun } from 'node:fs';
recordRun(${JSON.stringify(file)}, ${JSON.stringify(`${label}\n`)});
`;

/** The labels of what has run since `forgetRuns`, in order. */
export const executed = (): readonly string[] =>
  readFileSync(file, 'utf8').split('\n').filter(Boolean);

export const forgetRuns = (): void => {
  writeFileSync(file, '');
};

/** Holds up what a synthetic plugin does until the test lets it go on. Files again, for the same reason. */
export const pluginGate = {
  /** Code for an async method of the plugin, which waits there while the gate is closed. */
  code: `{
  const { existsSync, writeFileSync } = await import('node:fs');
  if (existsSync(${JSON.stringify(`${file}.closed`)})) writeFileSync(${JSON.stringify(`${file}.entered`)}, '');
  while (existsSync(${JSON.stringify(`${file}.closed`)})) await new Promise((next) => setTimeout(next, 5));
}`,
  close: (): void => {
    rmSync(`${file}.entered`, { force: true });
    writeFileSync(`${file}.closed`, '');
  },
  open: (): void => {
    rmSync(`${file}.closed`, { force: true });
  },
  /** Whether somebody waits there. */
  entered: (): boolean => existsSync(`${file}.entered`),
};
