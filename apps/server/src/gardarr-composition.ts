import type { Clock, Logger } from '@trickstarr/sdk';
import type { GardarrServices } from './api/gardarr/services.js';
import { createGardarrCatalog } from './application/gardarr/catalog.js';
import type { PresetStorage } from './application/gardarr/ports.js';
import { createGardarrPresets } from './application/gardarr/presets.js';
import { createGardarrSending } from './application/gardarr/sending.js';
import type { ArtifactResolutionService } from './application/resolution/resolution-service.js';
import { PluginManagementError } from './domain/managed-plugin.js';
import type { Settings } from './infrastructure/config.js';
import {
  hasGardarrToken,
  loadGardarrAccess,
  type GardarrAccess,
} from './infrastructure/gardarr/access.js';
import { createGardarrClient } from './infrastructure/gardarr/client.js';
import { newPresetId } from './infrastructure/gardarr/preset-id.js';
import { createPresetFile } from './infrastructure/gardarr/preset-file.js';
import { acquireOwnership, type Ownership } from './infrastructure/plugin-store/ownership.js';
import { resolveRoot } from './infrastructure/plugins/confined-file.js';
import type { NetworkOverrides } from './infrastructure/scraper/network-runtime.js';

export { hasGardarrToken, loadGardarrAccess, type GardarrAccess };

/** The right to change the data directory, for everybody who keeps something there. */
export interface DataDirectory {
  readonly root: string | undefined;
  readonly ownership: Ownership | undefined;
  readonly problem?: PresetStorage['readOnly'];
  release(): void;
}

const PROBLEMS: Readonly<Record<string, PresetStorage['readOnly']>> = {
  STORE_BUSY: 'busy',
  STORE_UNSUPPORTED: 'unsupported',
};

/**
 * Takes the lock of the data directory before the plugin store does, which would not share it otherwise. Never fails:
 * without the lock the presets are read-only, and a plugin store that needs it refuses by itself.
 */
export async function claimDataDirectory(
  directory: string,
  logger: Logger,
): Promise<DataDirectory> {
  let root: string | undefined;
  try {
    root = await resolveRoot(directory);
    const ownership = acquireOwnership(root);
    return Object.freeze({
      root,
      ownership,
      release: () => {
        ownership.release();
      },
    });
  } catch (error) {
    const reason = error instanceof PluginManagementError ? error.reason : 'STORE_UNAVAILABLE';
    logger.warn('the presets for Gardarr are read-only', { reason });
    return Object.freeze({
      root,
      ownership: undefined,
      problem: PROBLEMS[reason] ?? 'unavailable',
      release: () => undefined,
    });
  }
}

export interface GardarrRuntime {
  readonly services: GardarrServices;
  close(graceMs: number): Promise<void>;
}

export interface GardarrRuntimeOptions {
  readonly access: GardarrAccess;
  readonly data: DataDirectory;
  readonly resolution: ArtifactResolutionService;
  readonly settings: Settings;
  readonly network: NetworkOverrides | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

/** Wires the integration with Gardarr. No plugin, provider or scraper gets any part of it (ADR 041). */
export function createGardarrRuntime(options: GardarrRuntimeOptions): GardarrRuntime {
  const { access, data, resolution, settings, network, clock, logger } = options;
  const gardarr = createGardarrClient({
    access,
    clock,
    logger,
    ...(network?.io === undefined ? {} : { io: network.io }),
    ...(network?.ca === undefined ? {} : { ca: network.ca }),
  });
  const catalog = createGardarrCatalog(gardarr, clock);
  const storage = createPresetFile({
    root: data.root ?? settings.pluginStore.dataDirectory,
    ownership: data.ownership,
    readOnly: data.problem,
    logger,
  });
  const sending = createGardarrSending({ gardarr, resolution, clock, logger });
  return Object.freeze<GardarrRuntime>({
    services: Object.freeze({
      catalog,
      presets: createGardarrPresets({ storage, catalog, newId: newPresetId }),
      sending,
    }),
    close: async (graceMs) => {
      await Promise.all([sending.close(graceMs), storage.close()]);
    },
  });
}
