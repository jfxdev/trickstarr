import type {
  ArtifactSource,
  ArtifactSources,
  PackageSource,
} from '../../application/plugins/acquisition/ports.js';
import { PluginAcquisitionError, type NpmSelection } from '../../domain/plugin-acquisition.js';
import type { RegistryAccess } from '../registry-access.js';
import { createGithubSource } from './github-source.js';
import { localSource } from './local-source.js';
import { createNpmSource, createPackageSource } from './npm-source.js';
import { registryDestination } from './registry-destination.js';
import { createRemoteClient, type RemoteClientOptions } from './remote-client.js';

export interface ArtifactSourcesOptions extends Omit<RemoteClientOptions, 'destinations'> {
  /** Private registries, besides the public one. */
  readonly registries?: readonly RegistryAccess[];
}

/** Contacts nobody until something is acquired. */
export function createArtifactSources({
  registries = [],
  ...options
}: ArtifactSourcesOptions): ArtifactSources {
  const client = createRemoteClient(options);
  // Each has a client of its own. What is opened for one, its token and its authorities serve no other.
  const opened = registries.map((registry) => {
    const { id, ca } = registry;
    const own = createRemoteClient({
      ...options,
      ...(ca === undefined ? {} : { ca }),
      destinations: registryDestination(registry),
    });
    return {
      id,
      client: own,
      source: { ...createNpmSource(own, registry), ...createPackageSource(own, registry) },
    };
  });
  const published = createNpmSource(client);
  const configured = new Map(opened.map(({ id, source }) => [id, source]));
  const configuredOne = (id: string) => {
    const source = configured.get(id);
    if (source !== undefined) return source;
    throw new PluginAcquisitionError('SELECTION_INVALID', 'the registry is not configured');
  };
  const npm: ArtifactSource<NpmSelection> = {
    async acquire(selection, call) {
      const { registry } = selection;
      const source = registry === undefined ? published : configuredOne(registry);
      return source.acquire(selection, call);
    },
  };
  const packages: PackageSource = {
    describe: async (selection, call) =>
      configuredOne(selection.registry).describe(selection, call),
  };
  return Object.freeze({
    npm,
    packages,
    github: createGithubSource(client),
    local: localSource,
    close: async () => {
      await Promise.all([client, ...opened.map((entry) => entry.client)].map((one) => one.close()));
    },
  });
}
