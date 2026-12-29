import { isDeepStrictEqual } from 'node:util';
import {
  isSdkCompatible,
  providerManifestSchema,
  SDK_VERSION,
  type JsonObject,
  type Logger,
  type Provider,
  type ProviderManifest,
} from '@trickstarr/sdk';
import { AppError } from '../domain/errors.js';
import type { ExecutableProvider, ExecutableProviders } from './execution/executable-providers.js';
import type { PluginFailureCode } from '../domain/managed-plugin.js';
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
  /** Enabled providers whose code could not be started. Empty unless that is tolerated. */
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
  /** Goes on without providers whose code cannot be started. What can be checked before that must still be right. */
  readonly tolerateFailures?: boolean;
}

/** Processes that start at once. */
const MAX_STARTS = 4;

interface Admitted<T> {
  readonly candidate: T;
  readonly manifest: ProviderManifest;
  /** Set for enabled providers only. */
  readonly config: JsonObject | undefined;
}

function reject(issues: readonly string[]): never {
  throw new AppError('PROVIDERS_INVALID', 'Provider registration failed', issues);
}

/** Checks everything that can be checked without executing provider code. */
function admit<T extends ProviderDescription>(
  candidates: readonly T[],
  options: Pick<RegistryOptions, 'settings' | 'validator' | 'sdkVersion'>,
): Admitted<T>[] {
  const { settings, validator, sdkVersion = SDK_VERSION } = options;
  const issues: string[] = [];
  const admitted: Admitted<T>[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    const parsed = providerManifestSchema.safeParse(candidate.manifest);
    if (!parsed.success) {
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
      issues.push(`${id}: requires SDK "${manifest.sdk}", this server provides ${sdkVersion}`);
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
  return admitted;
}

/** Runs the same admission checks as startup without obtaining any executable provider. */
export function preflightProviders(
  descriptions: readonly ProviderDescription[],
  options: Pick<RegistryOptions, 'settings' | 'validator'>,
): void {
  admit(descriptions, options);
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

/** Checks every provider, loads the enabled ones, and keeps their code apart from their description. */
export async function registerProviders(options: RegistryOptions): Promise<ProviderRegistration> {
  const admitted = admit(await options.loader.discover(), options);
  const starting = admitted.flatMap((item) =>
    item.config === undefined ? [] : [{ item, config: item.config }],
  );
  const started = await settleAll(starting, MAX_STARTS, ({ item, config }) =>
    instantiate(item, config),
  );
  const executables = new Map<string, ExecutableProvider>();
  const failures: PluginLoadError[] = [];
  const failed = new Map<string, PluginFailureCode>();
  for (const [index, result] of started.entries()) {
    const { manifest } = (starting[index] as (typeof starting)[number]).item;
    if (result.status === 'fulfilled') {
      executables.set(manifest.id, result.value);
      warnOfDeprecation(manifest, options.logger);
    } else if (result.reason instanceof PluginLoadError) {
      failures.push(result.reason);
      failed.set(manifest.id, result.reason.code);
    } else {
      throw result.reason;
    }
  }
  const close = async (): Promise<void> => {
    await Promise.all([...executables.values()].map(async ({ process }) => process?.close()));
  };
  if (failures.length > 0) {
    if (options.tolerateFailures !== true) {
      await close();
      reject(failures.map(({ reason }) => reason));
    }
    for (const { code, reason } of failures) {
      options.logger.error('plugin could not be started', { code, reason });
    }
  }
  const all = Object.freeze(admitted.map(describe));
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
  const [item, ...others] = admit(await options.loader.discover(), options);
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
