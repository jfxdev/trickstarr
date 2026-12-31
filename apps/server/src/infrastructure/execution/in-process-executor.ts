import type { ProviderContext, ScopedScraper } from '@trickstarr/sdk';
import { createExecutor, type ExecutorEntry } from '../../application/execution/create-executor.js';
import type { ExecutableProvider } from '../../application/execution/executable-providers.js';
import type { LiveExecutor } from '../../application/execution/provider-executor.js';
import {
  createScopedContextFactory,
  type ContextDependencies,
} from '../../application/provider-context.js';
import type { ProviderRegistration } from '../../application/provider-registry.js';

/**
 * A provider that gives up after its first failed request may never look at the others. Their
 * rejection would otherwise be unhandled, and end the process.
 */
function handled<T>(request: Promise<T>): Promise<T> {
  request.catch(() => undefined);
  return request;
}

function withHandledRequests(context: ProviderContext): ProviderContext {
  const { scraper } = context;
  const interact = scraper.interact?.bind(scraper);
  return Object.freeze({
    ...context,
    scraper: Object.freeze<ScopedScraper>({
      fetch: (request) => handled(scraper.fetch(request)),
      render: (request) => handled(scraper.render(request)),
      ...(interact === undefined ? {} : { interact: (request) => handled(interact(request)) }),
    }),
  });
}

export interface InProcessExecutorOptions {
  /** Every enabled provider has already been verified and loaded. */
  readonly registration: ProviderRegistration;
  readonly contexts: ContextDependencies;
}

/** A provider together with its code, or without it if it is off. */
export interface LoadedEntry extends ExecutorEntry {
  readonly executable?: ExecutableProvider | undefined;
}

/**
 * Calls providers in this process. For a plugin that is an object that passes the call on to a process of its own (ADR
 * 035). **This is not a sandbox**: a provider that is part of this process can block it, ignore cancellation and bypass
 * its context. See ADR 013.
 */
export function createInProcessExecutor(
  options: InProcessExecutorOptions,
): LiveExecutor<LoadedEntry> {
  const { registration, contexts } = options;
  const { registry, executables, failed } = registration;
  const createContext = createScopedContextFactory(contexts);
  return createExecutor<LoadedEntry>({
    providers: registry.list().map((described) => ({
      ...described,
      executable: executables.get(described.manifest.id),
      failed: failed.has(described.manifest.id),
    })),
    clock: contexts.clock,
    logger: contexts.logger,
    invoke: ({ entry: { executable }, request, signal, deadline }) => {
      if (executable === undefined) throw new Error('The provider has not been loaded');
      const { provider } = executable;
      const context = withHandledRequests(
        createContext(executable, { signal, deadline, operation: request.operation }),
      );
      switch (request.operation) {
        case 'search':
          return provider.search(request.query, context);
        case 'resolve':
          return provider.resolve(request.ref, context);
        case 'health':
          return provider.health(context);
      }
    },
  });
}
