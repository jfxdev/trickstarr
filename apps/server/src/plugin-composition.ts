import type { Clock, Logger } from '@trickstarr/sdk';
import { createDeclarativeAcquisition } from './acquisition-composition.js';
import { createPluginManager } from './application/plugins/create-plugin-manager.js';
import type { PluginMaintenance, PluginPreflight } from './application/plugins/maintenance.js';
import type { PluginManager } from './application/plugins/plugin-manager.js';
import type { PluginRunner } from './application/plugins/plugin-runner.js';
import { reconcilePlugins } from './application/plugins/reconcile-plugins.js';
import { findVersion, NO_PLUGINS, sameContent } from './application/plugins/state.js';
import {
  preflightProviders,
  type IncompatibleProvider,
  type ProviderSettings,
} from './application/provider-registry.js';
import { AppError } from './domain/errors.js';
import {
  PluginManagementError,
  type ActivePlugin,
  type PluginManagementReason,
  type PluginState,
} from './domain/managed-plugin.js';
import { PluginAcquisitionError } from './domain/plugin-acquisition.js';
import type { PluginPin, PluginSource } from './domain/plugin.js';
import { CONFIG_SCHEMA_VERSION, type Settings } from './infrastructure/config.js';
import { ajvConfigValidator } from './infrastructure/config-validator.js';
import { contentHasher } from './infrastructure/content-hasher.js';
import { BACKUP_SCHEMA_VERSION } from './infrastructure/plugin-store/backup.js';
import { LEGACY_LOCKFILE_VERSION } from './infrastructure/plugin-store/lockfile.js';
import { describePlugins } from './infrastructure/plugins/discover-plugin-files.js';
import { openFilesystemPluginStore } from './infrastructure/plugin-store/filesystem-plugin-store.js';
import type { Ownership } from './infrastructure/plugin-store/ownership.js';
import type { RegistryAccess } from './infrastructure/registry-access.js';
import type { NetworkOverrides } from './infrastructure/scraper/network-runtime.js';

const NO_SOURCE = { directory: undefined, allow: [] };

/** Everything that is needed to start a plugin of the store. */
export interface LocatedPlugin {
  readonly source: PluginSource;
  readonly providers: Readonly<Record<string, ProviderSettings>>;
}

export interface PluginStartup<Registration> {
  readonly maintenance: PluginMaintenance;
  readonly source: PluginSource;
  readonly providers: Readonly<Record<string, ProviderSettings>>;
  /** A changed declaration is loaded before its store transaction can commit. */
  readonly registration?: Registration;
  /** A failed declaration can leave the prior committed set in service. */
  readonly reconciliationError?: string;
  /** Finds a plugin of the store, wherever it is by now. Absent where nothing is started later. */
  readonly locate?: (plugin: ActivePlugin) => Promise<LocatedPlugin>;
  /** The same for the files alone. */
  readonly find?: (pin: PluginPin) => Promise<PluginSource>;
  manage(runner: PluginRunner): PluginManager | undefined;
  close(): Promise<void>;
}

interface Closable {
  close(): Promise<void>;
}

export interface PluginStartupOptions<Registration extends Closable> {
  readonly settings: Settings;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly network?: NetworkOverrides | undefined;
  /** Of the data directory, if somebody else keeps something there as well. */
  readonly ownership?: Ownership | undefined;
  /** Used by a declaration only. The manager gets plugins from somebody else. */
  readonly registries: readonly RegistryAccess[];
  readonly register: (
    source: PluginSource,
    settings: Readonly<Record<string, ProviderSettings>>,
    locate: (pin: PluginPin) => Promise<PluginSource>,
  ) => Promise<Registration>;
}

function enabledSettings(source: PluginSource, settings: Settings): Settings['providers'] {
  return Object.fromEntries(
    source.allow.map(({ id }) => [id, { ...settings.providers[id], enabled: true }]),
  );
}

function assertDeclaration(settings: Settings, state: PluginState): void {
  const declaration = settings.declaration;
  if (declaration === undefined) return;
  const pins = new Map(declaration.desired.map((pin) => [pin.id, pin]));
  const matches = state.plugins.every((plugin) => {
    const pin = pins.get(plugin.id);
    return (
      pin !== undefined &&
      pin.enabled === plugin.enabled &&
      pin.version === plugin.desiredVersion &&
      sameContent(pin, findVersion(plugin, plugin.desiredVersion))
    );
  });
  if (pins.size !== state.plugins.length || !matches) {
    throw new PluginManagementError(
      'PREFLIGHT_FAILED',
      'the plugin state differs from the mounted declaration',
    );
  }
}

function refuse(error: unknown, id?: string): never {
  if (!(error instanceof AppError)) throw error;
  throw new PluginManagementError('PREFLIGHT_FAILED', error.issues.join('. '), id);
}

/** Checks manifest, SDK and configuration like a start does, without running any code. */
function assertRunnable(
  descriptions: Parameters<typeof preflightProviders>[0],
  providers: Settings['providers'],
  { id, tolerateFailures = false }: { readonly id?: string; readonly tolerateFailures?: boolean },
): readonly IncompatibleProvider[] {
  try {
    return preflightProviders(descriptions, {
      ...{ settings: providers, validator: ajvConfigValidator, tolerateFailures },
    });
  } catch (error) {
    return refuse(error, id);
  }
}

function preflightFor(settings: Settings): PluginPreflight {
  return async (source, state) => {
    assertDeclaration(settings, state);
    return assertRunnable(
      await describePlugins(source).catch((error: unknown) => refuse(error)),
      settings.pluginStore.mode === 'manual'
        ? settings.providers
        : enabledSettings(source, settings),
      { tolerateFailures: settings.pluginStore.mode === 'managed' },
    );
  };
}

const REFUSE_RECOVERY: ReadonlySet<PluginManagementReason> = new Set([
  'LOCK_LOST',
  'LOCKFILE_INVALID',
  'LOCKFILE_MISSING',
  'LOCKFILE_UNSUPPORTED',
  'STORE_BUSY',
  'STORE_UNSUPPORTED',
]);

/** Takes ownership of persistent state until the application closes. */
export async function preparePlugins<Registration extends Closable>(
  options: PluginStartupOptions<Registration>,
): Promise<PluginStartup<Registration>> {
  const { settings, clock, logger } = options;
  const { mode, dataDirectory: directory, limits } = settings.pluginStore;
  const { safeMode } = settings;
  const preflight = preflightFor(settings);
  const maintenance = {
    mode,
    safeMode,
    configVersion: CONFIG_SCHEMA_VERSION,
    backupVersion: BACKUP_SCHEMA_VERSION,
    backup: undefined,
    restore: undefined,
    migrate: undefined,
  };
  if (mode === 'manual') {
    return {
      maintenance: {
        ...maintenance,
        preflight: async () => {
          const incompatible = await preflight(settings.plugins, NO_PLUGINS);
          return {
            ...{
              lockfileVersion: LEGACY_LOCKFILE_VERSION,
              migrationAvailable: false,
              incompatible,
            },
          };
        },
      },
      source: safeMode ? NO_SOURCE : settings.plugins,
      providers: safeMode ? {} : settings.providers,
      manage: () => undefined,
      close: () => Promise.resolve(),
    };
  }

  let store: Awaited<ReturnType<typeof openFilesystemPluginStore>>;
  try {
    const { ownership } = options;
    store = await openFilesystemPluginStore({
      ...{ directory, logger, mode },
      ...(ownership === undefined ? {} : { ownership }),
    });
  } catch (error) {
    if (!safeMode || !(error instanceof PluginManagementError)) throw error;
    logger.warn('cannot open the plugin store in safe mode', { reason: error.reason });
    return {
      maintenance: { ...maintenance, preflight: () => Promise.reject(error) },
      source: NO_SOURCE,
      providers: {},
      manage: () => undefined,
      close: () => Promise.resolve(),
    };
  }

  const operations: PluginMaintenance = {
    ...maintenance,
    preflight: () => store.preflight(preflight),
    ...(safeMode
      ? {
          backup: () => store.backup(),
          restore: (input, signal) => store.restore(input, limits, preflight, signal),
          migrate: () => store.migrate(preflight),
        }
      : {}),
  };
  const locate = async (plugin: ActivePlugin): Promise<LocatedPlugin> => {
    const source = await store.find(plugin);
    return { source, providers: enabledSettings(source, settings) };
  };
  const check = async (plugin: ActivePlugin): Promise<void> => {
    const { source, providers } = await locate(plugin);
    const descriptions = await describePlugins(source).catch((error: unknown) =>
      refuse(error, plugin.id),
    );
    assertRunnable(descriptions, providers, { id: plugin.id });
  };
  const manager = (runner: PluginRunner | undefined) =>
    createPluginManager({
      store,
      runner,
      ...(runner === undefined ? {} : { check }),
      limits,
      hasher: contentHasher,
      clock,
      logger,
      mode,
    });
  if (safeMode) {
    return {
      maintenance: operations,
      source: NO_SOURCE,
      providers: {},
      close: () => store.close(),
      // Without a runner, because nothing may be started.
      manage: () => manager(undefined),
    };
  }

  let registration: Registration | undefined;
  const find = ({ id, version = '', manifestSha256, artifactSha256 }: PluginPin) =>
    store.find({ id, version, manifestSha256, artifactSha256 });
  try {
    const committed = await store.read();
    // A read-only filesystem can still start with the committed state.
    await store.recover().catch((error: unknown) => {
      if (!(error instanceof PluginManagementError)) throw error;
      logger.warn('the plugin store could not be cleaned up', { reason: error.reason });
    });

    let state: PluginState = committed;
    let reconciliationError: string | undefined;
    const declaration = settings.declaration;
    if (declaration !== undefined) {
      const acquisition = createDeclarativeAcquisition(options, declaration.bundleDirectory);
      const activation = { started: false };
      try {
        state = await reconcilePlugins({
          desired: declaration.desired,
          store,
          clock,
          limits,
          acquire: (pin) => acquisition.acquire(pin),
          beforeCommit: async (source) => {
            activation.started = true;
            registration = await options.register(source, enabledSettings(source, settings), find);
          },
        });
      } catch (error) {
        // The declared code itself has failed. An operator who declared it should notice, so nothing older takes its place.
        if (
          activation.started ||
          committed.plugins.length === 0 ||
          !(error instanceof PluginManagementError || error instanceof PluginAcquisitionError) ||
          (error instanceof PluginManagementError && REFUSE_RECOVERY.has(error.reason))
        ) {
          throw error;
        }
        reconciliationError = error.reason;
        logger.warn('plugin declaration failed, starting with the committed plugin set', {
          reason: reconciliationError,
          ...(error instanceof PluginManagementError && error.pluginId !== undefined
            ? { pluginId: error.pluginId }
            : {}),
        });
      } finally {
        await acquisition.close();
      }
    }

    const source = store.sourceOf(state);
    for (const id of Object.keys(settings.providers)) {
      if (!state.plugins.some((plugin) => plugin.id === id)) {
        logger.warn('configuration of a plugin that is not installed is ignored', {
          providerId: id,
        });
      }
    }
    return {
      maintenance: operations,
      source,
      providers: enabledSettings(source, settings),
      ...(registration === undefined ? {} : { registration }),
      ...(reconciliationError === undefined ? {} : { reconciliationError }),
      close: () => store.close(),
      locate,
      find,
      manage: manager,
    };
  } catch (error) {
    await registration?.close();
    await store.close();
    throw error;
  }
}
