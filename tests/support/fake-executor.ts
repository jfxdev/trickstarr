import { createFakeLogger, type FakeLogger } from '@trickstarr/provider-testing';
import {
  ProviderError,
  type JsonObject,
  type ProviderManifest,
  type ProviderManifestInput,
  type ReleaseCandidateInput,
  type ReleaseRef,
  type SearchQuery,
} from '@trickstarr/sdk';
import {
  createExecutor,
  type ExecutorEntry,
  type LiveExecutor,
  type ProviderCall,
  type ProviderRequest,
} from '@trickstarr/server';
import { sampleManifest } from './sample-provider.js';

/**
 * A provider made of plain functions. They may return anything, now or later, or throw. `call`
 * carries the signal and the deadline.
 */
export interface FakeProvider {
  /** Merged into the sample manifest: ID `sample`, version `1.0.0`, movies, no pagination. */
  readonly manifest?: Partial<ProviderManifestInput>;
  /** `true` unless set. */
  readonly enabled?: boolean;
  /** Names its content, as for a plugin. */
  readonly implementation?: string;
  /** An empty page unless set. */
  readonly search?: (query: SearchQuery, call: ProviderCall) => unknown;
  /** `NOT_FOUND` unless set. */
  readonly resolve?: (ref: ReleaseRef, call: ProviderCall) => unknown;
  /** Healthy unless set. */
  readonly health?: (call: ProviderCall) => unknown;
}

/** How a provider gets into a fake executor that runs already. */
export interface FakeEntry extends ExecutorEntry {
  readonly fake: FakeProvider;
}

export interface FakeExecutor extends LiveExecutor<FakeEntry> {
  /** Every call that reached a provider, in order. */
  readonly calls: readonly { readonly id: string; readonly request: ProviderRequest }[];
  readonly logger: FakeLogger;
}

export const fakeManifest = ({ manifest }: FakeProvider): ProviderManifest =>
  sampleManifest(manifest);

export const fakeEntry = (fake: FakeProvider): FakeEntry => ({
  manifest: fakeManifest(fake),
  enabled: fake.enabled ?? true,
  ...(fake.implementation === undefined ? {} : { implementation: fake.implementation }),
  fake,
});

/** Runs one call of a fake provider, without validating what comes out. */
export function answer(provider: FakeProvider, call: ProviderCall): unknown {
  const { request } = call;
  switch (request.operation) {
    case 'search':
      return provider.search === undefined ? { items: [] } : provider.search(request.query, call);
    case 'resolve':
      if (provider.resolve === undefined) throw new ProviderError('NOT_FOUND', 'No such release');
      return provider.resolve(request.ref, call);
    case 'health':
      return provider.health === undefined
        ? { status: 'healthy', checkedAt: Date.now() }
        : provider.health(call);
  }
}

/**
 * An executor for testing orchestration without plugins, scraper or browser. Only the way it reaches
 * a provider is fake: admission, deadlines, validation, errors and lifecycle are those of the server.
 *
 * Time is `Date.now` and `setTimeout`, so Vitest's fake timers control all of it.
 */
export function createFakeExecutor(...providers: readonly FakeProvider[]): FakeExecutor {
  const logger = createFakeLogger();
  const calls: { id: string; request: ProviderRequest }[] = [];
  const executor = createExecutor({
    providers: providers.map(fakeEntry),
    clock: { now: () => Date.now() },
    logger: () => logger,
    invoke: (call) => {
      calls.push({ id: call.manifest.id, request: call.request });
      return answer(call.entry.fake, call);
    },
  });
  return { ...executor, calls, logger };
}

/** A valid release. */
export function fakeRelease(
  ref: string,
  {
    attributes = {},
    ...overrides
  }: Partial<ReleaseCandidateInput> & {
    readonly attributes?: JsonObject;
  } = {},
): ReleaseCandidateInput {
  return {
    ref,
    category: 'movie',
    metadata: { name: ref, description: null, bio: null, releaseDate: null, attributes },
    infoHash: null,
    sizeBytes: null,
    seeders: null,
    ...overrides,
  };
}

/** Never settles and ignores cancellation. */
export const hang = (): Promise<never> => new Promise(() => undefined);

/** Settles after `ms` even if the call has ended, as a provider that ignores its signal does. */
export function after<T>(ms: number, produce: () => T): Promise<T> {
  return new Promise((resolve) => setTimeout(resolve, ms)).then(produce);
}

/** Waits for the end of the call and then reports it, as a cooperative provider does. */
export function untilEnded({ signal }: ProviderCall): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new ProviderError('CANCELLED', 'The call was cancelled'));
    });
  });
}
