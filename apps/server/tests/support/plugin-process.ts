import { duplexPair, type Duplex } from 'node:stream';
import { createFakeLogger } from '@trickstarr/provider-testing';
import { connect, type CallContext } from '../../src/infrastructure/plugin-process/connection.js';
import {
  createFrameReader,
  encodeFrame,
  type Frame,
} from '../../src/infrastructure/plugin-process/frames.js';
import {
  PROCESS_LIMITS,
  type ProcessLimits,
} from '../../src/infrastructure/plugin-process/limits.js';
import type { SpawnedProcess } from '../../src/infrastructure/plugin-process/spawn.js';

export interface FakeProcess extends SpawnedProcess {
  /** The end that the plugin has. */
  readonly far: Duplex;
  readonly kills: () => number;
  /** Ends by itself. */
  exit(code: number | null, signal?: NodeJS.Signals | null): void;
  resident: number | undefined;
}

/** A process that exists only as a pair of streams. */
export function fakeProcess({ started = true } = {}): FakeProcess {
  const [socket, far] = duplexPair();
  let kills = 0;
  let finish: (end: Awaited<SpawnedProcess['ended']>) => void = () => undefined;
  const ended = new Promise<Awaited<SpawnedProcess['ended']>>((resolve) => (finish = resolve));
  if (!started) finish({ started: false, code: null, signal: null });
  const process: FakeProcess = {
    socket,
    far,
    ended,
    resident: undefined,
    kills: () => kills,
    residentBytes: () => process.resident,
    exit: (code, signal = null) => {
      finish({ started: true, code, signal });
      far.destroy();
    },
    kill: () => {
      kills += 1;
      finish({ started: true, code: null, signal: 'SIGKILL' });
    },
  };
  return process;
}

/** The server's end, connected to a plugin that the test plays itself. */
export function played(limits: Partial<ProcessLimits> = {}) {
  const process = fakeProcess();
  const logger = createFakeLogger();
  const connection = connect({ process, logger, limits: { ...PROCESS_LIMITS, ...limits } });
  const told: Frame[] = [];
  const listeners = new Set<() => void>();
  process.far.on(
    'data',
    createFrameReader(PROCESS_LIMITS.unreadBytes, (frame) => {
      told.push(frame);
      for (const listener of listeners) listener();
    }),
  );
  return {
    process,
    logger,
    connection,
    say: (message: object, bytes?: Uint8Array) => process.far.write(encodeFrame(message, bytes)),
    /** The first message of this type, once it has arrived. */
    heard: (type: string, index = 0) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const look = (): void => {
          const found = told
            .map(({ message }) => message as Record<string, unknown>)
            .filter((message) => message['type'] === type)[index];
          if (found === undefined) return;
          listeners.delete(look);
          resolve(found);
        };
        listeners.add(look);
        look();
      }),
  };
}

export function callContext(overrides: Partial<CallContext> = {}): CallContext {
  return {
    config: {},
    signal: new AbortController().signal,
    now: 1000,
    deadline: 6000,
    logger: createFakeLogger(),
    offers: new Map(),
    ...overrides,
  };
}
