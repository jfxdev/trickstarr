import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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
const CHOOM = ['/usr/bin/choom', '/bin/choom'];
/** The kernel ends it before the server, which has 0. */
const OOM_SCORE_ADJUSTMENT = '200';
/** Otherwise any process of the same user could open the debugger of a plugin. Node.js before 22.14 has no such option. */
const NO_DEBUGGER = ['--disable-sigusr1'].filter((option) =>
  process.allowedNodeEnvironmentFlags.has(option),
);

let guard: readonly string[] | undefined;
let victim: readonly string[] | undefined;

/** The command that ties a process to the life of this one, or nothing if there is none. */
export const parentGuard = (platform = process.platform, places = SETPRIV): readonly string[] =>
  prefix(platform, places, ['--pdeathsig', 'KILL', '--']);

/**
 * The command that lets the kernel end a process before this one, or nothing if there is none. The server cannot write
 * that itself: in the image, Node.js is not readable, and the files of its processes in `/proc` belong to root.
 */
export const firstVictim = (platform = process.platform, places = CHOOM): readonly string[] =>
  prefix(platform, places, ['-n', OOM_SCORE_ADJUSTMENT, '--']);

function prefix(
  platform: NodeJS.Platform,
  places: readonly string[],
  options: readonly string[],
): readonly string[] {
  if (platform !== 'linux') return [];
  const program = places.find((path) => existsSync(path));
  if (program === undefined) return [];
  const command = [program, ...options];
  // Another implementation of the program may not know the options.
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
  victim ??= firstVictim();
  const node = [
    process.execPath,
    ...NO_DEBUGGER,
    `--max-old-space-size=${String(heapMegabytes)}`,
    '--v8-pool-size=1',
    CHILD_ENTRY,
  ];
  const [program = '', ...args] = [...victim, ...guard, ...node];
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
