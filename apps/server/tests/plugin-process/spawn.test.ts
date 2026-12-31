import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  childEnvironment,
  firstVictim,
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
      expect(firstVictim('linux', [works])).toEqual([works, '-n', '200', '--']);
      expect(firstVictim('linux', [program('foreign', 1)])).toEqual([]);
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

  it.runIf(existsSync('/usr/bin/choom'))('is what the kernel ends first', async () => {
    const child = spawnPluginProcess({ heapMegabytes: 32 });
    try {
      await vi.waitFor(() => {
        const pids = readFileSync(`/proc/self/task/${String(process.pid)}/children`, 'utf8');
        const scores = pids
          .trim()
          .split(' ')
          .map((pid) => readFileSync(`/proc/${pid}/oom_score_adj`, 'utf8').trim());
        expect(scores).toContain('200');
      });
    } finally {
      child.kill();
      await child.ended;
    }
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
