import { isDeepStrictEqual } from 'node:util';
import {
  isSdkCompatible,
  isSdkRange,
  providerManifestSchema,
  SDK_VERSION,
  type JsonObject,
  type Logger,
  type Provider,
  type ProviderManifest,
} from '@trickstarr/sdk';
import { AppError } from '../domain/errors.js';
import type { PluginFailureCode } from '../domain/managed-plugin.js';
import type { ExecutableProvider, ExecutableProviders } from './execution/executable-providers.js';
import {
  PluginLoadError,
  type ConfigValidator,
  type ProviderCandidate,
  type ProviderDescription,
  type ProviderLoader,
} from './ports.js';

export interface ProviderSettings {
  readonly enabled: boolean;
  /** Higher goes first among otherwise equal releases of a search. 0 unless set. */
  readonly priority?: number;
  readonly config?: unknown;
}

export interface EnabledProvider {
  readonly enabled: true;
  readonly manifest: ProviderManifest;
  /** May hold a credential of the operator. Do not publish or log it. */
  readonly config: JsonObject;
  /** Set for plugins. Names their exact content. */
  readonly implementation?: string;
}

export interface DisabledProvider {
  readonly enabled: false;
  readonly manifest: ProviderManifest;
}

/** Describes a provider. Plain, frozen data: nothing in it can be called. */
export type RegisteredProvider = EnabledProvider | DisabledProvider;

export interface ProviderRegistry {
  /** In registration order. An immutable snapshot of what can change (ADR 035). */
  list(): readonly RegisteredProvider[];
}

export interface ProviderRegistration {
  /** For everyone. */
  readonly registry: ProviderRegistry;
  /** For the executor only. */
  readonly executables: ExecutableProviders;
  /** By ID, the enabled providers that do not run. Empty unless that is tolerated. */
  readonly failed: ReadonlyMap<string, PluginFailureCode>;
  /** Ends the processes that this has started. For a server that does not come to run. */
  close(): Promise<void>;
}

export interface RegistryOptions {
  readonly loader: ProviderLoader;
  readonly settings: Readonly<Record<string, ProviderSettings>>;
  readonly validator: ConfigValidator;
  readonly logger: Logger;
  readonly sdkVersion?: string;
  /**
   * Goes on without a provider that is for another SDK, whose code is not run then, or that cannot be started. Everything else
   * must be right nevertheless: files, manifests and configuration.
   */
  readonly tolerateFailures?: boolean;
}

/** An enabled provider that this server does not run, because it is for another SDK. */
export interface IncompatibleProvider {
  readonly id: string;
  readonly version: string;
  /** The range that it declares. */
  readonly sdk: string;
}

/** Processes that start at once. */
const MAX_STARTS = 4;

interface Admitted<T> {
  readonly candidate: T;
  readonly manifest: ProviderManifest;
  /** Set for enabled providers only. */
  readonly config: JsonObject | undefined;
}

const requires = ({ id, sdk }: { readonly id: string; readonly sdk: string }, provided: string) =>
  `${id}: requires SDK "${sdk}", this server provides ${provided}`;

function reject(issues: readonly string[]): never {
  throw new AppError('PROVIDERS_INVALID', 'Provider registration failed', issues);
}

interface Admission<T> {
  readonly admitted: readonly Admitted<T>[];
  /** Empty unless that is tolerated. */
  readonly incompatible: readonly (IncompatibleProvider & {
    readonly reason: string;
    /** Absent if this server does not understand it, as that of an SDK that is newer. */
    readonly manifest?: ProviderManifest;
  })[];
}

/** What a manifest says of its SDK, even if the rest of it follows rules that this server does not know. */
function sdkOf(manifest: unknown): IncompatibleProvider | undefined {
  const { id, version, sdk } = (manifest ?? {}) as Readonly<Record<string, unknown>>;
  const known = typeof id === 'string' && typeof version === 'string' && typeof sdk === 'string';
  return known && isSdkRange(sdk) ? { id, version, sdk } : undefined;
}

/** Checks everything that can be checked without executing provider code. */
function admit<T extends ProviderDescription>(
  candidates: readonly T[],
  options: Pick<RegistryOptions, 'settings' | 'validator' | 'sdkVersion' | 'tolerateFailures'>,
): Admission<T> {
  const { settings, validator, sdkVersion = SDK_VERSION, tolerateFailures = false } = options;
  const issues: string[] = [];
  const admitted: Admitted<T>[] = [];
  const incompatible: Admission<T>['incompatible'][number][] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    const parsed = providerManifestSchema.safeParse(candidate.manifest);
    if (!parsed.success) {
      const declared = tolerateFailures ? sdkOf(candidate.manifest) : undefined;
      if (
        declared !== undefined &&
        !seen.has(declared.id) &&
        !isSdkCompatible(declared.sdk, sdkVersion)
      ) {
        seen.add(declared.id);
        incompatible.push({ ...declared, reason: requires(declared, sdkVersion) });
        continue;
      }
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join(', ');
      issues.push(`${candidate.origin}: invalid manifest (${detail})`);
      continue;
    }
    const manifest = parsed.data;
    const { id } = manifest;
    if (seen.has(id)) {
      issues.push(`${id}: duplicate provider ID (${candidate.origin})`);
      continue;
    }
    seen.add(id);
    if (!isSdkCompatible(manifest.sdk, sdkVersion)) {
      const reason = requires(manifest, sdkVersion);
      const { version, sdk } = manifest;
      if (tolerateFailures) incompatible.push({ id, version, sdk, reason, manifest });
      else issues.push(reason);
      continue;
    }

    const setting = Object.hasOwn(settings, id) ? settings[id] : undefined;
    let config: JsonObject | undefined;
    if (setting?.enabled === true) {
      const result = validator.validate(manifest.configSchema, setting.config ?? {});
      if (result.ok) config = result.value;
      else issues.push(`${id}: invalid configuration (${result.issues.join(', ')})`);
    }
    admitted.push({ candidate, manifest, config });
  }

  for (const id of Object.keys(settings)) {
    if (!seen.has(id)) issues.push(`${id}: configured but no such provider exists`);
  }
  if (issues.length > 0) reject(issues);
  return { admitted, incompatible };
}

/**
 * Runs the same admission checks as startup without obtaining any executable provider. Returns what a start would go on
 * without.
 */
export function preflightProviders(
  descriptions: readonly ProviderDescription[],
  options: Pick<RegistryOptions, 'settings' | 'validator' | 'tolerateFailures'>,
): readonly IncompatibleProvider[] {
  return admit(descriptions, options).incompatible.map(({ id, version, sdk }) => ({
    ...{ id, version, sdk },
  }));
}

function isProvider(value: unknown): value is Provider {
  if (typeof value !== 'object' || value === null) return false;
  const methods = value as Partial<Record<keyof Provider, unknown>>;
  return (['search', 'resolve', 'health'] as const).every(
    (name) => typeof methods[name] === 'function',
  );
}

const wrong = (id: string, reason: string) =>
  new PluginLoadError('PLUGIN_INVALID', `${id}: ${reason}`);

/** Starts the code of a provider that has been admitted. Rejects with `PluginLoadError`, whose reason is for the operator. */
async function instantiate(
  { candidate, manifest }: Admitted<ProviderCandidate>,
  config: JsonObject,
  signal?: AbortSignal,
): Promise<ExecutableProvider> {
  const { id } = manifest;
  const { implementation, process } = candidate;
  const stop = (): void => {
    void process?.close();
  };
  try {
    signal?.throwIfAborted();
    signal?.addEventListener('abort', stop, { once: true });
    let loaded: unknown;
    try {
      loaded = await candidate.load();
    } catch (error) {
      throw error instanceof PluginLoadError
        ? new PluginLoadError(
            error.code,
            `${id}: failed to load (${error.code === 'IMPORT_FAILED' ? error.reason : error.code})`,
          )
        : new PluginLoadError('IMPORT_FAILED', `${id}: failed to load (${(error as Error).name})`);
    }
    if (!isProvider(loaded)) throw wrong(id, 'does not implement search, resolve and health');
    const actual = providerManifestSchema.safeParse(loaded.manifest);
    if (!actual.success || !isDeepStrictEqual(actual.data, manifest)) {
      throw wrong(id, 'loaded manifest differs from the declared manifest');
    }
    return Object.freeze({
      manifest,
      provider: loaded,
      config,
      ...(implementation === undefined ? {} : { implementation }),
      ...(process === undefined ? {} : { process }),
    });
  } catch (error) {
    await process?.close();
    throw error;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

function describe({
  candidate,
  manifest,
  config,
}: Admitted<ProviderCandidate>): RegisteredProvider {
  if (config === undefined) return Object.freeze({ enabled: false, manifest });
  const { implementation } = candidate;
  return Object.freeze({
    enabled: true,
    manifest,
    config,
    ...(implementation === undefined ? {} : { implementation }),
  });
}

function warnOfDeprecation({ id, deprecation }: ProviderManifest, logger: Logger): void {
  if (deprecation === undefined) return;
  logger.warn('provider is deprecated', {
    providerId: id,
    since: deprecation.since,
    replacementId: deprecation.replacementId ?? null,
  });
}

/** Runs the work for every item, `limit` at a time, and settles when all of it has. */
async function settleAll<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = [];
  const queue = items.entries();
  const worker = async () => {
    for (const [index, item] of queue) [results[index]] = await Promise.allSettled([work(item)]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Checks every provider, loads the enabled ones, and keeps their code apart from their description. All or none, unless
 * failures are tolerated: if one cannot be started, the others are ended before this rejects.
 */
export async function registerProviders(options: RegistryOptions): Promise<ProviderRegistration> {
  const { tolerateFailures = false, logger } = options;
  const { admitted, incompatible } = admit(await options.loader.discover(), options);
  const starting = admitted.flatMap((item) =>
    item.config === undefined ? [] : [{ item, config: item.config }],
  );
  const started = await settleAll(starting, MAX_STARTS, ({ item, config }) =>
    instantiate(item, config),
  );
  const executables = new Map<string, ExecutableProvider>();
  const failed = new Map<string, PluginFailureCode>();
  const failures: unknown[] = [];
  for (const [index, result] of started.entries()) {
    const { manifest } = (starting[index] as (typeof starting)[number]).item;
    if (result.status === 'fulfilled') {
      executables.set(manifest.id, result.value);
      warnOfDeprecation(manifest, logger);
    } else if (tolerateFailures && result.reason instanceof PluginLoadError) {
      const { code, reason } = result.reason;
      failed.set(manifest.id, code);
      logger.error('plugin could not be started', { pluginId: manifest.id, code, reason });
    } else {
      failures.push(result.reason);
    }
  }
  const close = async (): Promise<void> => {
    await Promise.all([...executables.values()].map(async ({ process }) => process?.close()));
  };
  if (failures.length > 0) {
    await close();
    reject(
      failures.map((error) => {
        if (error instanceof PluginLoadError) return error.reason;
        throw error;
      }),
    );
  }
  for (const { id: pluginId, reason } of incompatible) {
    failed.set(pluginId, 'SDK_INCOMPATIBLE');
    logger.error('plugin could not be started', { pluginId, code: 'SDK_INCOMPATIBLE', reason });
  }
  // Listed as enabled, so that a search says what is missing. Without a manifest nobody could tell which searches that is.
  const missing = incompatible.flatMap(({ manifest }) =>
    manifest === undefined
      ? []
      : [Object.freeze({ enabled: true as const, manifest, config: Object.freeze({}) })],
  );
  const all = Object.freeze([...admitted.map(describe), ...missing]);
  return Object.freeze({
    registry: Object.freeze({ list: () => all }),
    executables: Object.freeze({ get: (id: string) => executables.get(id) }),
    failed,
    close,
  });
}

/** Checks one more provider like a start does, and starts its code. For a server that runs already. */
export async function registerProvider(
  options: Omit<RegistryOptions, 'tolerateFailures'> & { readonly signal?: AbortSignal },
): Promise<{ readonly described: RegisteredProvider; readonly executable: ExecutableProvider }> {
  const { admitted } = admit(await options.loader.discover(), options);
  const [item, ...others] = admitted;
  if (item?.config === undefined || others.length > 0) {
    throw new Error('Exactly one enabled provider is expected');
  }
  const executable = await instantiate(item, item.config, options.signal);
  warnOfDeprecation(item.manifest, options.logger);
  return { described: describe(item), executable };
}

/** A registry that can change. Every change replaces the list, so that a list that somebody holds stays as it is. */
export interface LiveRegistry extends ProviderRegistry {
  /** Takes the place of the one with the same ID, or goes last. */
  put(provider: RegisteredProvider): void;
  remove(id: string): void;
}

export function createLiveRegistry(initial: readonly RegisteredProvider[]): LiveRegistry {
  let all = initial;
  return Object.freeze<LiveRegistry>({
    list: () => all,
    put: (provider) => {
      const { id } = provider.manifest;
      const known = all.some(({ manifest }) => manifest.id === id);
      all = Object.freeze(
        known
          ? all.map((entry) => (entry.manifest.id === id ? provider : entry))
          : [...all, provider],
      );
    },
    remove: (id) => {
      all = Object.freeze(all.filter(({ manifest }) => manifest.id !== id));
    },
  });
}
