import type { GardarrCatalog } from '../../application/gardarr/catalog.js';
import type { GardarrPresets } from '../../application/gardarr/presets.js';
import type { GardarrSending } from '../../application/gardarr/sending.js';

/** Only for the session of the operator. Neither the API key nor a plugin leads here (ADR 041). */
export interface GardarrServices {
  readonly catalog: GardarrCatalog;
  readonly presets: GardarrPresets;
  readonly sending: Pick<GardarrSending, 'send' | 'check'>;
}
