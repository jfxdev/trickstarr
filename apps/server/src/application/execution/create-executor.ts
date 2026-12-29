import type { Clock, ProviderManifest, ReleaseRef, SearchQuery } from '@trickstarr/sdk';
import { AppError } from '../../domain/errors.js';
import { abortError, isTimeout } from '../network/failure.js';
import { LIMIT_CEILINGS } from '../network/limits.js';
import type { ProviderLoggerFactory } from '../ports.js';
import { diagnose, failure } from './failure.js';
import { readArtifact, readHealth, readSearchPage } from './output.js';
import type {
  ExecutionErrorCode,
  ExecutionFailure,
  ExecutionOptions,
  ExecutionOutcome,
  LiveExecutor,
  ProviderIdentity,
  ProviderStatus,
} from './provider-executor.js';

/** The most time one call may be given. */
export const MAX_EXECUTION_MS = LIMIT_CEILINGS.deadlineMs;

export type ProviderRequest =
  | { readonly operation: 'search'; readonly query: SearchQuery }
  | { readonly operation: 'resolve'; readonly ref: ReleaseRef }
  | { readonly operation: 'health' };

/** A provider as the executor knows it. */
export interface ExecutorEntry {
  readonly manifest: ProviderManifest;
  readonly enabled: boolean;
  readonly implementation?: string | undefined;
  /** Enabled, but without code that could be called. Listed as stopped. */
  readonly failed?: boolean;
}

export interface ProviderCall<Entry extends ExecutorEntry = ExecutorEntry> {
  /** The very object that was given to the executor. */
  readonly entry: Entry;
  readonly manifest: ProviderManifest;
  readonly request: ProviderRequest;
  /** Aborts when the call ends, for whatever reason, including success. */
  readonly signal: AbortSignal;
  /** Epoch milliseconds. */
  readonly deadline: number;
}

/**
 * Reaches the provider's code, and is all that differs between executors. The result and any error
 * are taken as untrusted, so neither needs checking here.
 */
export type ProviderInvoker<Entry extends ExecutorEntry = ExecutorEntry> = (
  call: ProviderCall<Entry>,
) => unknown;

export interface ExecutorOptions<Entry extends ExecutorEntry = ExecutorEntry> {
  readonly providers: readonly Entry[];
  readonly invoke: ProviderInvoker<Entry>;
  readonly clock: Clock;
  readonly logger: ProviderLoggerFactory;
}

interface Slot<Entry extends ExecutorEntry = ExecutorEntry> {
  readonly entry: Entry;
  readonly manifest: ProviderManifest;
  readonly activation: number;
  readonly stop: AbortController;
  draining: boolean;
  active: number;
  abandoned: number;
  /** Told when the last active call has ended. */
  idle: (() => void)[];
  /** Ends the time that a replaced provider has. */
  expire: () => void;
}

function statusOf({ entry, activation, draining, active, abandoned }: Slot): ProviderStatus {
  const { manifest, enabled, implementation } = entry;
  const leaving = active > 0 ? 'draining' : 'stopped';
  const lifecycle = !enabled ? 'disabled' : draining ? leaving : 'ready';
  return Object.freeze({
    manifest,
    ...(implementation === undefined ? {} : { implementation }),
    activation,
    lifecycle,
    active,
    abandoned,
  });
}

/** An identity without content accepts any. */
function answersTo({ entry }: Slot, { id, version, implementation }: ProviderIdentity): boolean {
  return (
    entry.manifest.id === id &&
    entry.manifest.version === version &&
    (implementation === undefined || implementation === entry.implementation)
  );
}

/** Settles with the work, or as soon as the signal aborts. */
function untilAborted(work: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(abortError(signal));
    };
    // The provider has already been called, and an abort during that call fires no event here.
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject);
  });
}

async function drain(slot: Slot, graceMs: number): Promise<void> {
  slot.draining = true;
  if (slot.active === 0) return;
  const timer = setTimeout(() => {
    slot.stop.abort();
  }, graceMs);
  // Aborting ends every active call, whether or not its provider cooperates.
  await new Promise<void>((resolve) => {
    slot.idle.push(resolve);
  });
  clearTimeout(timer);
}

/**
 * Admission, deadlines, lifecycle, output validation and error normalization around an invoker. See
 * ADR 013.
 */
export function createExecutor<Entry extends ExecutorEntry>(
  options: ExecutorOptions<Entry>,
): LiveExecutor<Entry> {
  const { invoke, clock, logger } = options;
  let activations = 0;
  const slotFor = (entry: Entry): Slot<Entry> => ({
    entry,
    manifest: entry.manifest,
    activation: ++activations,
    stop: new AbortController(),
    draining: entry.failed === true,
    active: 0,
    abandoned: 0,
    idle: [],
    expire: () => undefined,
  });
  const slots = new Map(options.providers.map((entry) => [entry.manifest.id, slotFor(entry)]));
  const leaving = new Set<Slot<Entry>>();

  function find(provider: ProviderIdentity): Slot<Entry> | undefined {
    const current = slots.get(provider.id);
    if (current !== undefined && answersTo(current, provider)) return current;
    return [...leaving].find((slot) => !slot.draining && answersTo(slot, provider));
  }

  function admit(provider: ProviderIdentity): Slot<Entry> | ExecutionErrorCode {
    const slot = find(provider) ?? slots.get(provider.id);
    if (slot === undefined) return 'UNKNOWN_PROVIDER';
    if (!slot.entry.enabled) return 'PROVIDER_DISABLED';
    if (!answersTo(slot, provider)) return 'VERSION_MISMATCH';
    return slot.draining ? 'PROVIDER_STOPPED' : slot;
  }

  /** Ends what is still on its way out, so that there is one at most for each ID. */
  function hurry(id: string): void {
    for (const slot of leaving) {
      if (slot.manifest.id !== id) continue;
      slot.stop.abort();
      slot.expire();
    }
  }

  /** Refuses new calls and finishes those that run, next to whatever has taken the place. */
  async function leave(slot: Slot<Entry>, graceMs: number): Promise<void> {
    leaving.add(slot);
    try {
      await drain(slot, graceMs);
    } finally {
      leaving.delete(slot);
    }
  }

  /** Lets searches that have begun go on with what they have begun with. */
  async function replace(slot: Slot<Entry>, graceMs: number): Promise<void> {
    leaving.add(slot);
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      slot.expire = resolve;
      timer = setTimeout(resolve, graceMs);
    });
    clearTimeout(timer);
    await leave(slot, 0);
  }

  function report({ id, version }: ProviderManifest, operation: string, error: unknown) {
    const { failure: found, reason } = diagnose(error);
    const { code } = found;
    // These need a fix in the provider. The others are ordinary answers of a source.
    const broken = code === 'INTERNAL' || code === 'INVALID_OUTPUT' || code === 'PARSE_FAILED';
    logger(id)[broken ? 'warn' : 'debug']('provider call failed', {
      operation,
      version,
      code,
      reason,
    });
    return found;
  }

  async function run<T>(
    slot: Slot<Entry>,
    request: ProviderRequest,
    read: (output: unknown, manifest: ProviderManifest) => T,
    { signal: caller, timeoutMs }: ExecutionOptions,
  ): Promise<{ readonly value: T } | { readonly error: ExecutionFailure }> {
    const { entry, manifest, stop } = slot;
    const allowedMs = timeoutMs > 0 ? Math.min(timeoutMs, MAX_EXECUTION_MS) : 0;
    const deadline = clock.now() + allowedMs;
    const own = new AbortController();
    const signal = AbortSignal.any([caller, stop.signal, own.signal]);

    /** Why the call must not go on, which overrides anything the provider says. */
    const interruption = (): ExecutionErrorCode | undefined => {
      if (signal.aborted) {
        if (stop.signal.aborted && signal.reason === stop.signal.reason) return 'PROVIDER_STOPPED';
        return isTimeout(signal) ? 'TIMEOUT' : 'CANCELLED';
      }
      // Code that never yields also keeps the timer from firing.
      return clock.now() >= deadline ? 'TIMEOUT' : undefined;
    };

    const early = interruption();
    if (early !== undefined) return { error: failure(early) };

    const timer = setTimeout(() => {
      own.abort(new DOMException('The deadline elapsed', 'TimeoutError'));
    }, allowedMs);
    slot.active += 1;
    const provider = { returned: false };
    // The constructor turns what a provider throws at once into a rejection.
    const work = new Promise<unknown>((resolve) => {
      resolve(invoke({ entry, manifest, request, signal, deadline }));
    }).finally(() => {
      provider.returned = true;
    });
    try {
      const output = await untilAborted(work, signal);
      const value = read(output, manifest);
      // Last, because validation takes time too.
      const code = interruption();
      return code === undefined ? { value } : { error: failure(code) };
    } catch (error) {
      const code = interruption();
      return {
        error: code === undefined ? report(manifest, request.operation, error) : failure(code),
      };
    } finally {
      clearTimeout(timer);
      // Tears down requests the provider left behind, which would hold up its next call.
      own.abort();
      if (!provider.returned) {
        slot.abandoned += 1;
        const done = () => {
          slot.abandoned -= 1;
        };
        work.then(done, done);
      }
      slot.active -= 1;
      if (slot.active === 0) for (const wake of slot.idle.splice(0)) wake();
    }
  }

  async function execute<T>(
    identity: ProviderIdentity,
    request: ProviderRequest,
    read: (output: unknown, manifest: ProviderManifest) => T,
    call: ExecutionOptions,
  ): Promise<ExecutionOutcome<T>> {
    const provider = Object.freeze({ id: identity.id, version: identity.version });
    const slot = admit(identity);
    const result =
      typeof slot === 'string' ? { error: failure(slot) } : await run(slot, request, read, call);
    return Object.freeze(
      'error' in result ? { ok: false, provider, ...result } : { ok: true, provider, ...result },
    );
  }

  return Object.freeze<LiveExecutor<Entry>>({
    providers: () => [...slots.values()].map(statusOf),
    leaving: () => [...leaving].map(statusOf),
    find: (provider) => {
      const slot = find(provider);
      return slot === undefined ? undefined : statusOf(slot);
    },
    search: (provider, query, call) =>
      execute(
        provider,
        { operation: 'search', query },
        (output, manifest) => readSearchPage(output, query, manifest),
        call,
      ),
    resolve: (provider, ref, call) =>
      execute(provider, { operation: 'resolve', ref }, readArtifact, call),
    health: (provider, call) => execute(provider, { operation: 'health' }, readHealth, call),
    drain: async (providerId, graceMs) => {
      const slot = slots.get(providerId);
      if (slot === undefined) throw new AppError('UNKNOWN_PROVIDER', 'Unknown provider');
      await drain(slot, graceMs);
    },
    activate: async (entry, graceMs) => {
      const { id } = entry.manifest;
      const before = slots.get(id);
      slots.set(id, slotFor(entry));
      if (before === undefined) return;
      hurry(id);
      if (before.draining || !before.entry.enabled) await leave(before, graceMs);
      else await replace(before, graceMs);
    },
    retire: async (providerId, graceMs) => {
      const slot = slots.get(providerId);
      if (slot === undefined) throw new AppError('UNKNOWN_PROVIDER', 'Unknown provider');
      slots.delete(providerId);
      hurry(providerId);
      await leave(slot, graceMs);
    },
    close: async (graceMs) => {
      const replaced = [...leaving];
      await Promise.all([...slots.values(), ...replaced].map((slot) => drain(slot, graceMs)));
      for (const slot of replaced) slot.expire();
    },
  });
}
