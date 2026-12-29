import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Duplex } from 'node:stream';
import { CHILD_ENTRY } from './child-entry.js';

/** A process of the operating system that runs `child-main.ts`. */
export interface SpawnedProcess {
  readonly socket: Duplex;
  /** Settles when it has ended, or could not be started. */
  readonly ended: Promise<{
    readonly started: boolean;
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  /** `undefined` where that is not known. */
  residentBytes(): number | undefined;
  /** Ends it at once, with whatever it has started in its process group. */
  kill(): void;
}

export type Spawner = (options: { readonly heapMegabytes: number }) => SpawnedProcess;

/** Places of util-linux. The PATH of the server is not used, because it could lead elsewhere. */
const SETPRIV = ['/usr/bin/setpriv', '/bin/setpriv'];
/** The kernel ends it before the server, which has 0. */
const OOM_SCORE_ADJUSTMENT = '200';

let guard: readonly string[] | undefined;

/** The command that ties a process to the life of this one, or nothing if there is none. */
export function parentGuard(platform = process.platform, places = SETPRIV): readonly string[] {
  if (platform !== 'linux') return [];
  const program = places.find((path) => existsSync(path));
  if (program === undefined) return [];
  const command = [program, '--pdeathsig', 'KILL', '--'];
  // Another implementation of the program may not know the option.
  const { status } = spawnSync(program, [...command.slice(1), process.execPath, '--version'], {
    stdio: 'ignore',
    env: {},
    timeout: 5000,
  });
  return status === 0 ? command : [];
}

/** Whether the kernel ends the processes of plugins together with this one, however that ends. */
export function endsWithParent(): boolean {
  guard ??= parentGuard();
  return guard.length > 0;
}

/** Nothing of the server's own variables, because they have its secrets. */
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env['TZ'] === undefined ? {} : { TZ: env['TZ'] };
}

export const spawnPluginProcess: Spawner = ({ heapMegabytes }) => {
  guard ??= parentGuard();
  const node = [
    process.execPath,
    `--max-old-space-size=${String(heapMegabytes)}`,
    '--v8-pool-size=1',
    CHILD_ENTRY,
  ];
  const [program = '', ...args] = [...guard, ...node];
  const child = spawn(program, args, {
    // Node.js closes every other descriptor. What a plugin prints would go around the logger, so it goes nowhere.
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    env: childEnvironment(process.env),
    cwd: '/',
    // A process group of its own, so that all of it can be ended, and Ctrl+C reaches the server only.
    detached: true,
  });
  const { pid } = child;
  const kill = (): void => {
    if (pid === undefined) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Everything in it has ended already.
    }
  };
  const ended = new Promise<Awaited<SpawnedProcess['ended']>>((resolve) => {
    child.on('error', () => {
      if (pid === undefined) resolve({ started: false, code: null, signal: null });
    });
    child.on('exit', (code, signal) => {
      // Programs that the plugin has started may still be there.
      kill();
      resolve({ started: true, code, signal });
    });
  });
  if (pid !== undefined && process.platform === 'linux') {
    try {
      writeFileSync(`/proc/${String(pid)}/oom_score_adj`, OOM_SCORE_ADJUSTMENT);
    } catch {
      // Then the kernel chooses by size.
    }
  }
  return {
    socket: child.stdio[3] as Duplex,
    ended,
    residentBytes: () => {
      if (process.platform !== 'linux') return undefined;
      try {
        const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
        const kilobytes = /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1];
        return kilobytes === undefined ? undefined : Number(kilobytes) * 1024;
      } catch {
        return undefined;
      }
    },
    kill,
  };
};
