import type { Logger } from '@trickstarr/sdk';
import type { ProviderLoader } from '../../application/ports.js';
import { implementationOf } from '../../domain/managed-plugin.js';
import type { PluginPin, PluginSource } from '../../domain/plugin.js';
import { supervisePlugin } from '../plugin-process/plugin-process.js';
import { endsWithParent } from '../plugin-process/spawn.js';
import { discoverPluginFiles } from './discover-plugin-files.js';

const nothing = (): void => undefined;
const SILENT: Logger = { debug: nothing, info: nothing, warn: nothing, error: nothing };

/** Names the plugin in everything that is logged about its process. */
function about(logger: Logger, pluginId: string): Logger {
  return {
    debug: (message, fields) => {
      logger.debug(message, { ...fields, pluginId });
    },
    info: (message, fields) => {
      logger.info(message, { ...fields, pluginId });
    },
    warn: (message, fields) => {
      logger.warn(message, { ...fields, pluginId });
    },
    error: (message, fields) => {
      logger.error(message, { ...fields, pluginId });
    },
  };
}

export interface DirectoryLoaderOptions {
  /** Hears about the processes of the plugins. */
  readonly logger?: Logger;
  /** Finds a plugin again when its process has to be started again. Where it was the first time, unless set. */
  readonly locate?: (pin: PluginPin) => Promise<PluginSource>;
  /** Whether the system ends the processes of plugins together with the server. */
  readonly guarded?: () => boolean;
}

/**
 * Finds the allowed plugins in a local directory, which may be read-only. All of them are verified
 * before the first candidate is returned, so one bad plugin means that none runs. Each one runs in a process of its own
 * (ADR 035).
 */
export function directoryProviderLoader(
  source: PluginSource,
  { logger = SILENT, locate, guarded = endsWithParent }: DirectoryLoaderOptions = {},
): ProviderLoader {
  return Object.freeze({
    discover: () => {
      if (source.allow.length > 0 && !guarded()) {
        logger.warn('processes of plugins may outlive a server that is killed: setpriv is missing');
      }
      return discoverPluginFiles(source, ({ id, manifest, artifact }, pin) => {
        const process = supervisePlugin({
          id,
          artifact,
          reload: async () => {
            const again = await (locate?.(pin) ?? { directory: source.directory, allow: [pin] });
            const [bytes] = await discoverPluginFiles(again, (plugin) => plugin.artifact);
            return bytes as Buffer;
          },
          logger: about(logger, id),
        });
        return {
          origin: `plugin:${id}`,
          manifest,
          implementation: implementationOf(pin),
          process,
          load: () => process.load(),
        };
      });
    },
  });
}
