import { isRegistryHost } from '../../domain/managed-plugin.js';
import type { GardarrSettings } from '../config.js';
import { allowingPrivate } from '../scraper/address-policy.js';
import type { DestinationPolicy } from '../scraper/dialer.js';

/**
 * What the operator has opened for Gardarr. Besides that of a plugin registry the only policy that can include private
 * addresses, so lint keeps it away from everything but the client of Gardarr (ADR 041).
 */
export const gardarrDestination = ({
  port,
  privateAddresses,
}: Pick<GardarrSettings, 'port' | 'privateAddresses'>): DestinationPolicy =>
  Object.freeze({
    port,
    acceptsHost: isRegistryHost,
    acceptsAddress: allowingPrivate(privateAddresses),
  });
