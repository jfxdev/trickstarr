import type { Duplex } from 'node:stream';
import type { Clock, Logger, ProviderContext } from '@trickstarr/sdk';
import { importArtifact } from '../plugins/import-artifact.js';
import { createFrameReader, encodeFrame, type Frame } from './frames.js';
import {
  LOG_LEVELS,
  MAX_FRAME_BYTES,
  MAX_LOG_FIELDS,
  MAX_LOG_TEXT,
  OPERATIONS,
  type FromPlugin,
  type Operation,
  type ToPlugin,
  type WireError,
} from './protocol.js';
import { describeThrown, NotJson, pack, stackOf, toJson, unpack } from './values.js';

/*
 * Runs in the process of a plugin, next to its code. **Nothing here protects the server**, because the plugin could
 * change all of it: the server checks what arrives. It imports nothing but Node.js, to keep the process small.
 */

/** The server trusts the length it sends itself. This only keeps a damaged stream from filling the memory. */
const MAX_INCOMING_BYTES = 64 * 1024 * 1024;
/** The server keeps the time of a start, and ends this process earlier. */
const IMPORT_TIMEOUT_MS = 60_000;

type Method = (...args: unknown[]) => unknown;
type Methods = Partial<Record<Operation, Method>>;

interface OpenRequest {
  readonly call: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

/** Looks like the error of the SDK, which plugins recognize by its shape, because each has a copy of its own. */
class ScraperError extends Error {
  override readonly name = 'ProviderError';
  readonly retry: { readonly retryAfterMs: number } | undefined;
  constructor(
    readonly code: string,
    message: string,
    retryAfterMs?: number,
  ) {
    super(message);
    this.retry = retryAfterMs === undefined ? undefined : { retryAfterMs };
  }
}

function errorOf(error: WireError): Error {
  if (error.kind === 'typed') {
    return new ScraperError(error.code, error.message ?? 'The request failed', error.retryAfterMs);
  }
  const other = new Error('The request failed');
  if (error.name !== null) other.name = error.name;
  return other;
}

function nameOf(error: unknown): string | null {
  const described = describeThrown(error);
  return described.kind === 'typed' ? 'ProviderError' : described.name;
}

const text = (value: unknown): string => String(value).slice(0, MAX_LOG_TEXT);

function plainFields(fields: unknown): Record<string, string | number | boolean | null> {
  if (typeof fields !== 'object' || fields === null) return {};
  return Object.fromEntries(
    Object.entries(fields)
      .slice(0, MAX_LOG_FIELDS)
      .map(([key, value]: [string, unknown]): [string, string | number | boolean | null] => {
        const name = key.slice(0, 100);
        if (typeof value === 'string') return [name, text(value)];
        if (typeof value === 'number')
          return [name, Number.isFinite(value) ? value : String(value)];
        return [name, value === null || typeof value === 'boolean' ? value : '[OMITTED]'];
      }),
  );
}

export interface ChildOptions {
  readonly socket: Duplex;
  readonly exit: (code: number) => void;
  /** Where errors that nobody has caught are announced. */
  readonly process: Pick<NodeJS.Process, 'on'>;
}

/** Serves one plugin until the server closes the socket. */
export function runChild({ socket, exit, process }: ChildOptions): void {
  const calls = new Map<number, AbortController>();
  const requests = new Map<number, OpenRequest>();
  let plugin: Methods = {};
  let lastRequest = 0;

  const send = (message: FromPlugin, bytes?: Uint8Array): void => {
    socket.write(encodeFrame(message, bytes));
  };

  /** Everything a call still waits for ends with it. */
  const finish = (call: number, reason: DOMException): void => {
    calls.get(call)?.abort(reason);
    calls.delete(call);
    for (const [id, request] of requests) {
      if (request.call !== call) continue;
      requests.delete(id);
      request.reject(new ScraperError('CANCELLED', 'The call has ended'));
    }
  };

  const ask = (call: number, operation: string, args: readonly unknown[]): Promise<unknown> => {
    const answer = new Promise<unknown>((resolve, reject) => {
      if (!calls.has(call)) {
        reject(new ScraperError('CANCELLED', 'The call has ended'));
        return;
      }
      const request = ++lastRequest;
      requests.set(request, { call, resolve, reject });
      const wire = args.map((arg) => {
        try {
          return toJson(arg);
        } catch {
          // Refused by the server, as it would be if the value had reached it.
          return null;
        }
      });
      send({ type: 'request', call, request, operation, args: wire });
    });
    // A provider that gives up after its first failed request may never look at the others.
    answer.catch(() => undefined);
    return answer;
  };

  const contextOf = (
    message: Extract<ToPlugin, { type: 'call' }>,
    signal: AbortSignal,
  ): ProviderContext => {
    const { call, now, timeoutMs, offers, config } = message;
    const started = performance.now();
    const clock: Clock = { now: () => Math.floor(now + performance.now() - started) };
    const parts: Record<string, Record<string, Method>> = {};
    for (const offer of offers) {
      const [part = '', method = ''] = offer.split('.');
      (parts[part] ??= {})[method] = (...args) => ask(call, offer, args);
    }
    const logger = Object.fromEntries(
      LOG_LEVELS.map((level) => [
        level,
        (line: unknown, fields: unknown) => {
          if (!calls.has(call)) return;
          send({ type: 'log', call, level, message: text(line), fields: plainFields(fields) });
        },
      ]),
    ) as unknown as Logger;
    for (const part of Object.values(parts)) Object.freeze(part);
    return Object.freeze({
      ...parts,
      config,
      clock: Object.freeze(clock),
      signal,
      deadline: now + timeoutMs,
      logger: Object.freeze(logger),
    }) as unknown as ProviderContext;
  };

  const answer = (call: number, output: unknown): void => {
    try {
      const { wire, bytes } = pack(output);
      const frame = encodeFrame({ type: 'result', call, result: wire } satisfies FromPlugin, bytes);
      if (frame.byteLength <= MAX_FRAME_BYTES) socket.write(frame);
      else send({ type: 'invalid', call, at: 'output' });
    } catch (error) {
      if (!(error instanceof NotJson)) throw error;
      send({ type: 'invalid', call, at: error.at.slice(0, 200) });
    }
  };

  const serve = async (message: Extract<ToPlugin, { type: 'call' }>): Promise<void> => {
    const { call, operation, argument } = message;
    const controller = new AbortController();
    calls.set(call, controller);
    try {
      const context = contextOf(message, controller.signal);
      const args = operation === 'health' ? [context] : [argument, context];
      // As a method, because a provider may be an instance of a class.
      answer(call, await plugin[operation]?.(...args));
    } catch (error) {
      send({ type: 'error', call, error: describeThrown(error) });
    } finally {
      finish(call, new DOMException('The call has ended', 'AbortError'));
    }
  };

  const load = async (id: string, artifact: Uint8Array): Promise<void> => {
    try {
      const loaded = await importArtifact({ id, artifact }, IMPORT_TIMEOUT_MS);
      plugin = typeof loaded === 'object' && loaded !== null ? loaded : {};
      const complete = OPERATIONS.every((name) => typeof plugin[name] === 'function');
      let manifest: unknown;
      try {
        manifest = toJson((plugin as { readonly manifest?: unknown }).manifest);
      } catch {
        // It cannot be the one that was declared, and is reported as absent.
      }
      send({ type: 'ready', complete, ...(manifest === undefined ? {} : { manifest }) });
    } catch (error) {
      send({ type: 'failed', name: nameOf(error), stack: stackOf(error) });
    }
  };

  const receive = ({ message, bytes }: Frame): void => {
    const told = message as ToPlugin;
    switch (told.type) {
      case 'init':
        void load(told.id, bytes);
        return;
      case 'call':
        void serve(told);
        return;
      case 'cancel':
        // The call stays until the provider has returned, which the server counts.
        calls
          .get(told.call)
          ?.abort(
            told.timeout
              ? new DOMException('The deadline elapsed', 'TimeoutError')
              : new DOMException('The call was cancelled', 'AbortError'),
          );
        return;
      case 'reply': {
        const request = requests.get(told.request);
        requests.delete(told.request);
        if (told.ok) request?.resolve(unpack(told.result, bytes));
        else request?.reject(errorOf(told.error));
        return;
      }
      case 'ping':
        send({ type: 'pong', nonce: told.nonce });
        return;
    }
  };

  process.on('uncaughtExceptionMonitor', (error: unknown) => {
    send({ type: 'crash', name: nameOf(error), stack: stackOf(error) });
  });
  // The server has gone, or has given this process up.
  socket.on('error', () => {
    exit(1);
  });
  socket.on('close', () => {
    exit(0);
  });
  socket.on('data', createFrameReader(MAX_INCOMING_BYTES, receive));
}
