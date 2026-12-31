import type { Clock, ProviderContext } from '@trickstarr/sdk';
import type { CacheFactory, ProviderLoggerFactory, ScraperCall, ScraperFactory } from './ports.js';
import type { EnabledProvider } from './provider-registry.js';

export interface ContextDependencies {
  readonly clock: Clock;
  readonly logger: ProviderLoggerFactory;
  readonly scrapers: ScraperFactory;
  readonly caches?: CacheFactory;
}

export type ScopedContextFactory = (
  entry: Pick<EnabledProvider, 'manifest' | 'config' | 'implementation'>,
  bounds: ScraperCall,
) => ProviderContext;

/** Builds the scoped capabilities for a call whose time is kept by the caller. */
export function createScopedContextFactory(
  dependencies: ContextDependencies,
): ScopedContextFactory {
  const { clock, logger, scrapers, caches } = dependencies;
  return ({ manifest, config, implementation }, bounds) =>
    Object.freeze({
      config,
      clock,
      signal: bounds.signal,
      deadline: bounds.deadline,
      logger: logger(manifest.id),
      scraper: scrapers.create(manifest, bounds),
      ...(caches === undefined ? {} : { cache: caches.create(manifest, implementation) }),
    });
}
