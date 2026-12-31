import { isRegistryHost } from '../../domain/managed-plugin.js';
import type { RegistrySettings } from '../config.js';
import { allowingPrivate } from '../scraper/address-policy.js';
import type { DestinationPolicy } from '../scraper/dialer.js';

/**
 * What the operator has opened for one registry. Besides that of Gardarr the only policy that can include private
 * addresses, so lint keeps it away from everything but the plugin sources (ADR 032).
 */
export const registryDestination = ({
  port,
  privateAddresses,
}: Pick<RegistrySettings, 'port' | 'privateAddresses'>): DestinationPolicy =>
  Object.freeze({
    port,
    acceptsHost: isRegistryHost,
    acceptsAddress: allowingPrivate(privateAddresses),
  });
