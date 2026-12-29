import { AsyncResource } from 'node:async_hooks';
import {
  PROVIDER_ERROR_CODES,
  ProviderError,
  type Logger,
  type ProviderErrorCode,
  type RetryHint,
} from '@trickstarr/sdk';
import { InvalidOutput } from '../../application/execution/output.js';
import { PluginLoadError } from '../../application/ports.js';
import type { PluginFailureCode } from '../../domain/managed-plugin.js';
import { createFrameReader, encodeFrame, FrameError, type Frame } from './frames.js';
import type { ProcessLimits } from './limits.js';
import { fromPluginSchema, type PluginMessage } from './messages.js';
import { MAX_FRAME_BYTES, type Operation, type ToPlugin, type WireError } from './protocol.js';
import type { SpawnedProcess } from './spawn.js';
import { describeThrown, pack, unpack } from './values.js';

/** What one call lends to the plugin. The server has made all of it, and checks how it is used. */
export interface CallContext {
  readonly config: unknown;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly now: number;
  readonly logger: Logger;
  /** By `part.method`. The plugin can ask for these and for nothing else. */
  readonly offers: ReadonlyMap<string, (...args: readonly unknown[]) => Promise<unknown>>;
}

export interface Ready {
  readonly complete: boolean;
  readonly manifest: unknown;
}

interface OpenCall {
  readonly context: CallContext;
  /** Runs work on behalf of whoever made the call, so that logs name the request. */
  readonly within: (work: () => void) => void;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  logLines: number;
  /** When its caller stopped waiting. */
  lostAt: number | undefined;
}

export interface ConnectionOptions {
  readonly process: SpawnedProcess;
  readonly limits: ProcessLimits;
  /** Of the server, about the plugin. */
  readonly logger: Logger;
}

/** The server's side of one process, from its start to its end. */
export interface Connection {
  /** Hands over the verified plugin and waits until it has been imported. Rejects with `PluginLoadError`. */
  load(id: string, artifact: Uint8Array): Promise<Ready>;
  /** Settles when the plugin does, or when its process ends. */
  call(operation: Operation, argument: unknown, context: CallContext): Promise<unknown>;
  /** Settles once the process has ended. `code` says why. */
  readonly ended: Promise<PluginLoadError>;
  residentBytes(): number | undefined;
  /** Ends the process at once. */
  kill(): void;
}

const KNOWN_CODES: ReadonlySet<string> = new Set(PROVIDER_ERROR_CODES);
const LETTERS = /^[A-Za-z]{1,40}$/;
const nameOf = (name: string | null): string =>
  name !== null && LETTERS.test(name) ? name : 'unnamed error';

/** What the provider has thrown, as far as it is known. Not an `Error` if that was none. */
function thrownBy({ error: wire }: Extract<PluginMessage, { type: 'error' }>): unknown {
  if (wire.kind === 'typed') {
    if (!KNOWN_CODES.has(wire.code)) return new Error('unknown code');
    const { retryAfterMs } = wire;
    const retry: RetryHint | undefined = retryAfterMs === undefined ? undefined : { retryAfterMs };
    return new ProviderError(
      wire.code as ProviderErrorCode,
      'Reported by the plugin',
      retry === undefined ? {} : { retry },
    );
  }
  if (wire.name === null) return undefined;
  const other = new Error('Thrown by the plugin');
  other.name = wire.name;
  return other;
}

/** Tokens that come back with time. */
function createBucket(perSecond: number, burst: number): (cost: number) => boolean {
  let tokens = burst;
  let at = performance.now();
  return (cost) => {
    const now = performance.now();
    tokens = Math.min(burst, tokens + ((now - at) / 1000) * perSecond);
    at = now;
    tokens -= cost;
    return tokens >= 0;
  };
}

export function connect({ process, limits, logger }: ConnectionOptions): Connection {
  const { socket } = process;
  const calls = new Map<number, OpenCall>();
  const allowMessages = createBucket(limits.messagesPerSecond, limits.messageBurst);
  const allowBytes = createBucket(limits.bytesPerSecond, limits.byteBurst);
  let lastCall = 0;
  let openRequests = 0;
  let nonce = 0;
  let unanswered = 0;
  let checks: NodeJS.Timeout | undefined;
  let loading:
    | { readonly resolve: (ready: Ready) => void; readonly reject: (error: unknown) => void }
    | undefined;
  /** Set once the server has decided to end the process. */
  let verdict: PluginLoadError | undefined;

  const end = (code: PluginFailureCode, reason: string): void => {
    verdict ??= new PluginLoadError(code, reason);
    process.kill();
  };

  const send = (message: ToPlugin, bytes?: Uint8Array): void => {
    if (verdict !== undefined || socket.destroyed) return;
    socket.write(encodeFrame(message, bytes));
    if (socket.writableLength > limits.unreadBytes) end('UNRESPONSIVE', 'does not read');
  };

  const reply = async (request: number, work: () => Promise<unknown>): Promise<void> => {
    try {
      const { wire, bytes } = pack(await work());
      send({ type: 'reply', request, ok: true, result: wire }, bytes);
    } catch (error) {
      const described: WireError = describeThrown(error);
      // The server has written the messages of its typed errors.
      const message = described.kind === 'typed' ? { message: (error as Error).message } : {};
      send({ type: 'reply', request, ok: false, error: { ...described, ...message } });
    }
  };

  const serve = (
    { context, within }: OpenCall,
    { request, operation, args }: Extract<PluginMessage, { type: 'request' }>,
  ): void => {
    const offer = context.offers.get(operation);
    if (offer === undefined) {
      end('PROTOCOL_VIOLATION', 'asked for an unknown operation');
      return;
    }
    if (openRequests >= limits.openRequests) {
      const refusal = new ProviderError('UNAVAILABLE', 'Too many requests at once');
      void reply(request, () => Promise.reject(refusal));
      return;
    }
    openRequests += 1;
    within(() => {
      void reply(request, async () => offer(...args)).finally(() => {
        openRequests -= 1;
      });
    });
  };

  const settle = (id: number, work: (call: OpenCall) => void): void => {
    const call = calls.get(id);
    // A second answer to the same call means nothing.
    if (call === undefined) return;
    calls.delete(id);
    work(call);
  };

  const receive = ({ message: untrusted, bytes }: Frame, size: number): void => {
    if (verdict !== undefined) return;
    if (!allowMessages(1) || !allowBytes(size)) {
      end('PROTOCOL_VIOLATION', 'sent too much');
      return;
    }
    const parsed = fromPluginSchema.safeParse(untrusted);
    if (!parsed.success) {
      end('PROTOCOL_VIOLATION', 'sent an unknown message');
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case 'ready':
        loading?.resolve({ complete: message.complete, manifest: message.manifest });
        return;
      case 'failed':
        logger.warn('plugin could not be loaded', {
          error: nameOf(message.name),
          stack: message.stack.join('; '),
        });
        end('IMPORT_FAILED', nameOf(message.name));
        return;
      case 'crash':
        logger.error('plugin has thrown an error that it did not catch', {
          error: nameOf(message.name),
          stack: message.stack.join('; '),
        });
        return;
      case 'result':
        settle(message.call, ({ resolve }) => {
          const { value, bytesAt } = message.result;
          resolve(unpack({ value, ...(bytesAt === undefined ? {} : { bytesAt }) }, bytes));
        });
        return;
      case 'invalid':
        settle(message.call, ({ reject }) => {
          const at = /^[\w.-]+$/.test(message.at) ? message.at : 'output';
          reject(new InvalidOutput(`${at}: not a JSON value`));
        });
        return;
      case 'error':
        settle(message.call, ({ reject }) => {
          reject(thrownBy(message));
        });
        return;
      case 'request': {
        const call = calls.get(message.call);
        // The call may have ended while this was on its way.
        if (call !== undefined) serve(call, message);
        return;
      }
      case 'log': {
        const call = calls.get(message.call);
        if (call === undefined || ++call.logLines > limits.logLinesPerCall) return;
        call.within(() => {
          call.context.logger[message.level](message.message, message.fields);
        });
        return;
      }
      case 'pong':
        if (message.nonce === nonce) unanswered = 0;
        return;
    }
  };

  /** Looks after a process that has been loaded. */
  const check = (): void => {
    const resident = process.residentBytes();
    if (resident !== undefined && resident > limits.residentBytes) {
      end('OUT_OF_MEMORY', 'uses too much memory');
      return;
    }
    const now = performance.now();
    const lost = [...calls.values()].filter(
      ({ lostAt }) => lostAt !== undefined && now - lostAt > limits.lostCallMs,
    );
    // They would keep it out of service without anybody noticing (ADR 013).
    if (lost.length >= limits.lostCalls) {
      end('UNRESPONSIVE', 'calls do not return');
      return;
    }
    // Counted instead of timed, so that a pause of the server is not taken for one of the plugin.
    if (unanswered >= limits.missedChecks) {
      end('UNRESPONSIVE', 'does not answer');
      return;
    }
    unanswered += 1;
    send({ type: 'ping', nonce: ++nonce });
  };

  const read = createFrameReader(MAX_FRAME_BYTES, receive);
  socket.on('data', (chunk: Buffer) => {
    if (verdict !== undefined) return;
    try {
      read(chunk);
    } catch (error) {
      if (!(error instanceof FrameError)) throw error;
      end('PROTOCOL_VIOLATION', error.message);
    }
  });
  // Writing to a process that has just ended fails. That it ended is known soon.
  socket.on('error', () => undefined);
  // It cannot be reached any more, whether it runs or not. Its last words, if any, have been read by now.
  let closed = false;
  socket.on('close', () => {
    closed = true;
    process.kill();
  });

  const ended = process.ended.then(async ({ started, code, signal }) => {
    if (started && !closed) {
      // What it sent before its end may still be on its way.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        socket.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    clearInterval(checks);
    const wasLoading = loading !== undefined;
    const killed = signal === 'SIGKILL' || signal === 'SIGABRT';
    verdict ??= !started
      ? new PluginLoadError('PROCESS_FAILED', 'could not be started')
      : killed
        ? new PluginLoadError('OUT_OF_MEMORY', signal)
        : new PluginLoadError(
            wasLoading ? 'IMPORT_FAILED' : 'CRASHED',
            signal ?? `exit code ${String(code)}`,
          );
    socket.destroy();
    loading?.reject(verdict);
    const lost = new Error('The process of the plugin has ended');
    for (const [id] of calls)
      settle(id, ({ reject }) => {
        reject(lost);
      });
    return verdict;
  });

  return Object.freeze<Connection>({
    ended,
    residentBytes: () => process.residentBytes(),
    kill: () => {
      end('CRASHED', 'ended by the server');
    },
    load: async (id, artifact) => {
      const timer = setTimeout(() => {
        end('START_TIMEOUT', 'was not ready in time');
      }, limits.startMs);
      try {
        const ready = await new Promise<Ready>((resolve, reject) => {
          loading = { resolve, reject };
          send({ type: 'init', id }, artifact);
        });
        checks = setInterval(check, limits.checkMs);
        return ready;
      } finally {
        loading = undefined;
        clearTimeout(timer);
      }
    },
    call: (operation, argument, context) =>
      new Promise((resolve, reject) => {
        if (verdict !== undefined) {
          reject(new ProviderError('UNAVAILABLE', 'The plugin is being started again'));
          return;
        }
        const id = ++lastCall;
        const { signal, config, now, deadline, offers } = context;
        const call: OpenCall = {
          context,
          within: AsyncResource.bind((work: () => void) => {
            work();
          }),
          resolve,
          reject,
          logLines: 0,
          lostAt: undefined,
        };
        calls.set(id, call);
        send({
          type: 'call',
          call: id,
          operation,
          ...(argument === undefined ? {} : { argument }),
          config,
          now,
          timeoutMs: Math.max(0, deadline - now),
          offers: [...offers.keys()],
        });
        const onAbort = (): void => {
          // The executor aborts after every call. This one is over by then.
          if (!calls.has(id)) return;
          call.lostAt = performance.now();
          const timeout = signal.reason instanceof Error && signal.reason.name === 'TimeoutError';
          send({ type: 'cancel', call: id, timeout });
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }),
  });
}
