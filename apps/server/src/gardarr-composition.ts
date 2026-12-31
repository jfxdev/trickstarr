import type { Clock, Logger } from '@trickstarr/sdk';
import type { GardarrServices } from './api/gardarr/services.js';
import { createGardarrCatalog } from './application/gardarr/catalog.js';
import {
  hasGardarrToken,
  loadGardarrAccess,
  type GardarrAccess,
} from './infrastructure/gardarr/access.js';
import { createGardarrClient } from './infrastructure/gardarr/client.js';
import type { NetworkOverrides } from './infrastructure/scraper/network-runtime.js';

export { hasGardarrToken, loadGardarrAccess, type GardarrAccess };

export interface GardarrRuntime {
  readonly services: GardarrServices;
  close(): void;
}

export interface GardarrRuntimeOptions {
  readonly access: GardarrAccess;
  readonly network: NetworkOverrides | undefined;
  readonly clock: Clock;
  readonly logger: Logger;
}

/** Wires the integration with Gardarr. No plugin, provider or scraper gets any part of it (ADR 041). */
export function createGardarrRuntime(options: GardarrRuntimeOptions): GardarrRuntime {
  const { access, network, clock, logger } = options;
  const gardarr = createGardarrClient({
    access,
    clock,
    logger,
    ...(network?.io === undefined ? {} : { io: network.io }),
    ...(network?.ca === undefined ? {} : { ca: network.ca }),
  });
  const catalog = createGardarrCatalog(gardarr, clock);
  return Object.freeze<GardarrRuntime>({
    services: Object.freeze({
      catalog,
    }),
    close: () => {
      gardarr.close();
    },
  });
}
