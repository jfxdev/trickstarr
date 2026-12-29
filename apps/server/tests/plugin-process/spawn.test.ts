import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  childEnvironment,
  parentGuard,
  spawnPluginProcess,
} from '../../src/infrastructure/plugin-process/spawn.js';

describe('the process of a plugin', () => {
  it('gets the time zone and no other variable', () => {
    expect(
      childEnvironment({ TZ: 'UTC', TRICKSTARR_API_KEY: 'secret', NODE_OPTIONS: 'x' }),
    ).toEqual({ TZ: 'UTC' });
    expect(childEnvironment({ PATH: '/bin' })).toEqual({});
  });

  it('is tied to the server where a program for that works', () => {
    const directory = mkdtempSync(join(tmpdir(), 'trickstarr-guard-'));
    try {
      const program = (name: string, code: number) => {
        const path = join(directory, name);
        writeFileSync(path, `#!/bin/sh\nexit ${String(code)}\n`);
        chmodSync(path, 0o700);
        return path;
      };
      const works = program('works', 0);
      expect(parentGuard('linux', [join(directory, 'none'), works])).toEqual([
        works,
        '--pdeathsig',
        'KILL',
        '--',
      ]);
      // Such as another implementation without the option.
      expect(parentGuard('linux', [program('old', 1), works])).toEqual([]);
      expect(parentGuard('linux', [])).toEqual([]);
      expect(parentGuard('darwin', [works])).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('ends when it is told to, also twice', async () => {
    const process = spawnPluginProcess({ heapMegabytes: 32 });
    process.kill();
    await expect(process.ended).resolves.toEqual({ started: true, code: null, signal: 'SIGKILL' });
    process.kill();
    expect(process.residentBytes()).toBeUndefined();
  });

  it('that cannot be started says so', async () => {
    const { execPath } = process;
    process.execPath = '/does/not/exist';
    try {
      // On Linux the program that ties it to the server starts, and does not find it.
      const { started, code } = await spawnPluginProcess({ heapMegabytes: 32 }).ended;
      expect(started ? code !== 0 : code === null).toBe(true);
    } finally {
      process.execPath = execPath;
    }
  });
});
