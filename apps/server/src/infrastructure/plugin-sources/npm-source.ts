import { z } from 'zod';
import type { ArtifactSource } from '../../application/plugins/acquisition/ports.js';
import {
  NPM_REGISTRY,
  parseArchiveDigest,
  PluginAcquisitionError,
  type NpmSelection,
} from '../../domain/plugin-acquisition.js';
import type { RegistryAccess } from '../registry-access.js';
import { HTTPS_PORT } from '../scraper/dialer.js';
import { isAllowedUrl } from '../scraper/target.js';
import type { RemoteClient } from './remote-client.js';

const versionSchema = z.object({
  name: z.string(),
  version: z.string(),
  dist: z.object({ tarball: z.string(), integrity: z.string().optional() }),
});
const packageSchema = z.object({
  name: z.string(),
  versions: z.record(z.string(), z.unknown()),
});

/** The differences between the public registry and a private one. */
interface Registry {
  readonly source: string;
  readonly host: string;
  readonly port: number;
  /** What to send with every request, to this host and port only. */
  readonly headers: () => Readonly<Record<string, string>>;
  readonly accept: string;
  readonly pathOf: (name: string, version: string) => string;
  /** Finds the version in what is at that path. */
  readonly find: (document: unknown, name: string, version: string) => unknown;
}

const encoded = (name: string) => name.replace('/', '%2F');

const PUBLIC: Registry = {
  source: 'npm',
  host: NPM_REGISTRY,
  port: HTTPS_PORT,
  headers: () => ({}),
  accept: 'application/json',
  pathOf: (name, version) => `/${encoded(name)}/${version}`,
  find: (document) => document,
};

const undescribed = () =>
  new PluginAcquisitionError(
    'SOURCE_INVALID',
    'the registry did not describe the selected version',
  );

/**
 * Reads the document of the whole package, the only one that every npm client relies on. Forgejo has none for
 * a single version.
 */
function privateRegistry({ id, host, port, path, token }: RegistryAccess): Registry {
  return {
    source: id,
    host,
    port,
    headers: () => (token === undefined ? {} : { authorization: token.authorization() }),
    // The short form, from registries that have it.
    accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9',
    pathOf: (name) => `${path}${encoded(name)}`,
    find: (document, name, version) => {
      const described = packageSchema.safeParse(document);
      if (!described.success || described.data.name !== name) throw undescribed();
      const { versions } = described.data;
      if (Object.hasOwn(versions, version)) return versions[version];
      throw new PluginAcquisitionError('NOT_FOUND', 'the registry does not have this version');
    },
  };
}

/**
 * Packages of one registry. Only the archive is read: `package.json`, its scripts and its
 * dependencies have no meaning here, and npm itself is not involved.
 */
export function createNpmSource(
  client: RemoteClient,
  access?: RegistryAccess,
): ArtifactSource<NpmSelection> {
  const registry = access === undefined ? PUBLIC : privateRegistry(access);
  const { source, host, port, accept } = registry;
  return {
    async acquire({ package: name, version }, call) {
      const document = await client.json(
        {
          source,
          host,
          path: registry.pathOf(name, version),
          headers: { ...registry.headers(), accept },
        },
        call,
      );
      const described = versionSchema.safeParse(registry.find(document, name, version));
      if (
        !described.success ||
        described.data.name !== name ||
        described.data.version !== version
      ) {
        throw undescribed();
      }
      const { tarball, integrity = '' } = described.data.dist;
      // Several digests are allowed, but two of the same kind would leave open which one counts.
      const strong = integrity.split(/\s+/).filter((entry) => entry.startsWith('sha512-'));
      const [text = ''] = strong;
      const published = strong.length === 1 ? parseArchiveDigest(text) : undefined;
      if (published === undefined) {
        throw new PluginAcquisitionError(
          'INTEGRITY_MISSING',
          'the registry has no SHA-512 digest of the version',
        );
      }
      if (!URL.canParse(tarball) || !isAllowedUrl(new URL(tarball), [host], port)) {
        throw new PluginAcquisitionError(
          'DESTINATION_REFUSED',
          'the registry keeps the version somewhere else',
        );
      }
      const bytes = await client.download(
        {
          source,
          host,
          path: new URL(tarball).pathname,
          headers: { ...registry.headers(), accept: 'application/octet-stream' },
          // Nowhere else, so what is in the headers stays with the registry, too.
          redirectHosts: [],
        },
        call,
      );
      return {
        bytes,
        published,
        provenance: () => ({
          type: 'npm',
          registry: host,
          package: name,
          version,
          integrity: text,
        }),
      };
    },
  };
}
