import { isSdkCompatible, SDK_VERSION, type Clock, type Logger } from '@trickstarr/sdk';
import {
  isPluginProvenance,
  PluginManagementError,
  type ActivePlugin,
  type InstalledVersion,
  type ManagedPlugin,
  type PluginDigests,
  type PluginLifecycleState,
  type PluginState,
  type PluginStoreMode,
} from '../../domain/managed-plugin.js';
import type { ContentHasher } from '../ports.js';
import { inspectPackage } from './inspect-package.js';
import type {
  ManagedPluginStatus,
  PluginManagementStatus,
  PluginManager,
  RemovedPluginStatus,
  TrustApproval,
} from './plugin-manager.js';
import type { PluginRunner, PluginServiceView } from './plugin-runner.js';
import type { PluginStore } from './plugin-store.js';
import type { PluginStoreLimits } from './settings.js';
import {
  addVersion,
  findPlugin,
  findVersion,
  replacePlugin,
  replaceVersion,
  rollBack,
  sameContent,
  selectVersion,
} from './state.js';

export interface PluginManagerOptions {
  readonly store: PluginStore;
  /** Puts what is stored into effect. Absent in safe mode, where nothing runs. */
  readonly runner: PluginRunner | undefined;
  /** What can be checked before a plugin is started. Rejects with `PluginManagementError`. */
  readonly check?: (plugin: ActivePlugin) => Promise<void>;
  readonly limits: PluginStoreLimits;
  readonly hasher: ContentHasher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly sdkVersion?: string;
  readonly mode?: PluginStoreMode;
}

function checkApproval(approval: TrustApproval, actual: PluginDigests, id: string): void {
  // Adapters pass on what they were sent, so the type alone is no proof.
  if ((approval as { readonly trusted?: unknown } | undefined)?.trusted !== true) {
    throw new PluginManagementError('NOT_APPROVED', 'the operator has not approved it', id);
  }
  if (approval.expected !== undefined && !sameContent(approval.expected, actual)) {
    throw new PluginManagementError('DIGEST_MISMATCH', 'the files are not the approved ones', id);
  }
}

export function createPluginManager(options: PluginManagerOptions): PluginManager {
  const {
    store,
    runner,
    check,
    limits,
    hasher,
    clock,
    logger,
    sdkVersion = SDK_VERSION,
    mode = 'managed',
  } = options;

  /** The installed version whose content serves. Its name alone could be reused. */
  const runningVersion = ({ id, versions }: ManagedPlugin): string | undefined => {
    const runs = runner?.view(id).active;
    return runs ? versions.find((version) => sameContent(version, runs))?.version : undefined;
  };

  const viewOf = ({ id, enabled }: ManagedPlugin): PluginServiceView =>
    runner?.view(id) ?? {
      state: enabled ? 'activation-pending' : 'disabled',
      active: null,
      failure: null,
      activeCalls: 0,
    };

  const describe = (state: PluginState): PluginManagementStatus => {
    const plugins = state.plugins.map((plugin): ManagedPluginStatus => {
      const view = viewOf(plugin);
      return Object.freeze({
        ...plugin,
        ...view,
        versions: plugin.versions.map((version) => ({
          ...version,
          compatible: isSdkCompatible(version.sdk, sdkVersion),
        })),
        pendingActivation: view.state !== 'active' && view.state !== 'disabled',
      });
    });
    const removed = (runner?.leaving() ?? [])
      .filter(({ id }) => !state.plugins.some((plugin) => plugin.id === id))
      .map((plugin): RemovedPluginStatus => {
        const { activeCalls } = (runner as PluginRunner).view(plugin.id);
        return Object.freeze({ ...plugin, state: 'draining', activeCalls });
      });
    // Where no command can do it.
    const stuck: readonly PluginLifecycleState[] =
      runner === undefined ? ['activation-pending'] : mode === 'declarative' ? ['failed'] : [];
    return Object.freeze({
      plugins,
      removed,
      restartRequired: plugins.some(({ state: found }) => stuck.includes(found)),
    });
  };

  /** A version may only become the one to run if its files are intact and it fits this server. */
  const assertUsable = async (
    id: string,
    version: InstalledVersion,
    { runs }: { readonly runs: boolean },
  ): Promise<void> => {
    if (!isSdkCompatible(version.sdk, sdkVersion)) {
      throw new PluginManagementError(
        'SDK_INCOMPATIBLE',
        `requires SDK "${version.sdk}", this server provides ${sdkVersion}`,
        id,
      );
    }
    await store.verify(id, version);
    // The configuration of a plugin that stays off may still be missing.
    if (!runs) return;
    const { manifestSha256, artifactSha256 } = version;
    await check?.({ id, version: version.version, manifestSha256, artifactSha256 });
  };

  const assertManaged = (): void => {
    if (mode === 'declarative') {
      throw new PluginManagementError(
        'PLUGINS_DECLARATIVE',
        'edit the plugin declaration and restart the server',
      );
    }
  };

  /**
   * Reads the state and puts it into effect, in case a change whose outcome was unknown has been made after all. Doing
   * that twice is harmless, but a state must not follow a newer one.
   */
  const follow = async (): Promise<PluginState> => {
    for (;;) {
      const before = runner?.revision();
      const state = await store.read();
      if (runner?.revision() !== before) continue;
      runner?.apply(state);
      return state;
    }
  };

  /** Everything that changes the state goes through here. `retry` names a plugin that is to be started even if it has failed. */
  const update = async (
    edit: Parameters<PluginStore['update']>[0],
    retry?: string,
  ): ReturnType<PluginStore['update']> => {
    assertManaged();
    try {
      const state = await store.update((current, generation) => {
        // In the order of the changes: if the one before has failed but was stored, no later read may
        // show it any more.
        runner?.apply(current);
        return edit(current, generation);
      });
      runner?.apply(state, retry);
      return state;
    } catch (error) {
      // The only failure after which the change may have been made nevertheless. If this cannot be read
      // either, the next status or change finds out.
      if (error instanceof PluginManagementError && error.reason === 'STORE_UNAVAILABLE') {
        await follow().catch(() => undefined);
      }
      throw error;
    }
  };

  const change = async (
    id: string,
    action: string,
    edit: (plugin: ManagedPlugin) => ManagedPlugin | undefined | Promise<ManagedPlugin | undefined>,
    { retry = false } = {},
  ): Promise<PluginManagementStatus> => {
    let changed = false as boolean;
    const state = await update(
      async (current) => {
        const edited = await edit(findPlugin(current, id));
        changed = edited !== undefined;
        return edited === undefined ? undefined : { state: replacePlugin(current, edited) };
      },
      retry ? id : undefined,
    );
    if (changed) logger.info(action, { pluginId: id });
    // Its start takes a bounded time. If it fails, the change stays, and the status says so (ADR 035).
    await runner?.settled(id);
    return describe(state);
  };

  return Object.freeze<PluginManager>({
    async status() {
      return describe(await follow());
    },

    inspect: (files) => inspectPackage(files, hasher, sdkVersion),

    async install(request) {
      assertManaged();
      const { files, source } = request;
      const { manifest, ...content } = inspectPackage(files, hasher, sdkVersion);
      const { id, version, sdk } = manifest;
      checkApproval(request.approval, content, id);
      if (!isPluginProvenance(source)) {
        throw new PluginManagementError(
          'SOURCE_INVALID',
          'the source is not described validly',
          id,
        );
      }

      let changed = true as boolean;
      const state = await update(async (current, generation) => {
        const installed = current.plugins
          .find((plugin) => plugin.id === id)
          ?.versions.find((entry) => entry.version === version);
        if (installed === undefined) {
          const installedAt = new Date(clock.now()).toISOString();
          const added = { version, generation, sdk, ...content, source, installedAt };
          return {
            state: addVersion(current, id, added, limits),
            add: { id, version: added, files },
          };
        }
        if (!sameContent(installed, content)) {
          throw new PluginManagementError(
            'VERSION_CONFLICT',
            'the version is installed with other content',
            id,
          );
        }
        const intact = await store.verify(id, installed).then(
          () => true,
          () => false,
        );
        changed = !intact;
        if (intact) return undefined;
        const repaired = { ...installed, generation };
        return {
          state: replaceVersion(current, id, repaired),
          add: { id, version: repaired, files },
        };
      });
      if (changed) {
        const { artifactSha256 } = content;
        logger.info('plugin installed', { pluginId: id, version, artifactSha256 });
      }
      return describe(state);
    },

    enable: (id) =>
      change(
        id,
        'plugin enabled',
        async (plugin) => {
          await assertUsable(id, findVersion(plugin, plugin.desiredVersion), { runs: true });
          return plugin.enabled ? undefined : { ...plugin, enabled: true };
        },
        { retry: true },
      ),

    disable: (id) =>
      change(id, 'plugin disabled', (plugin) =>
        plugin.enabled ? { ...plugin, enabled: false } : undefined,
      ),

    selectVersion: (id, version, approval) =>
      change(
        id,
        'plugin version selected',
        async (plugin) => {
          const installed = findVersion(plugin, version);
          if (approval !== undefined) checkApproval(approval, installed, id);
          await assertUsable(id, installed, { runs: plugin.enabled });
          return plugin.desiredVersion === version
            ? undefined
            : selectVersion(plugin, version, runningVersion(plugin));
        },
        { retry: true },
      ),

    rollback: (id, version) =>
      change(
        id,
        'plugin rolled back',
        async (plugin) => {
          const edited = rollBack(plugin, version);
          await assertUsable(id, findVersion(plugin, version), { runs: plugin.enabled });
          return edited;
        },
        { retry: true },
      ),

    removeVersion: (id, version) =>
      change(id, 'plugin version removed', (plugin) => {
        findVersion(plugin, version);
        const used = [plugin.desiredVersion, plugin.previousVersion, runningVersion(plugin)];
        if (used.includes(version)) {
          throw new PluginManagementError('VERSION_IN_USE', 'the version is still in use', id);
        }
        return { ...plugin, versions: plugin.versions.filter((v) => v.version !== version) };
      }),

    async remove(id) {
      const state = await update((current) => {
        findPlugin(current, id);
        return { state: { plugins: current.plugins.filter((plugin) => plugin.id !== id) } };
      });
      logger.info('plugin removed', { pluginId: id });
      return describe(state);
    },

    close: async () => {
      await store.close();
      await runner?.close();
    },
  });
}
