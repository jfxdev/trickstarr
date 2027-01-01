import type { StaticAssets } from '../../application/ports.js';
import type { GardarrServices } from '../gardarr/services.js';

/** What the web UI needs besides the services behind the public API and administration. */
export interface UiServices {
  readonly assets: StaticAssets;
  readonly version: string;
  /** Absent unless Gardarr is configured. Then there is no route for it. */
  readonly gardarr?: GardarrServices;
}
