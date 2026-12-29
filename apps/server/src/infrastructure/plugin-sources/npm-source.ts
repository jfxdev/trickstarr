import { z } from 'zod';
import type {
  AcquisitionCall,
  ArtifactSource,
  PackageSource,
} from '../../application/plugins/acquisition/ports.js';
import {
  isRemoteSelection,
  NPM_REGISTRY,
  parseArchiveDigest,
  PluginAcquisitionError,
  type ArchiveDigest,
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

/** One path has all versions of a package. */
interface PrivateRegistry extends Registry {
  readonly pathOf: (name: string) => string;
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
  new PluginAcquisitionError('SOURCE_INVALID', 'the registry did not describe what was selected');

/** The versions in the document of a whole package, whatever they are. */
function versionsIn(document: unknown, name: string): Readonly<Record<string, unknown>> {
  const described = packageSchema.safeParse(document);
  if (!described.success || described.data.name !== name) throw undescribed();
  return described.data.versions;
}

/** What describes one version, if it does. */
function describedVersion(value: unknown, name: string, version: string) {
  const { data } = versionSchema.safeParse(value);
  return data?.name === name && data.version === version ? data : undefined;
}

/**
 * The digest that an installation needs, and that decides whether a listed version can be installed. Several are allowed,
 * but two of the same kind would leave open which one counts.
 */
function strongDigest(
  integrity = '',
): { readonly text: string; readonly digest: ArchiveDigest } | undefined {
  const [text = '', ...others] = integrity
    .split(/\s+/)
    .filter((entry) => entry.startsWith('sha512-'));
  const digest = others.length === 0 ? parseArchiveDigest(text) : undefined;
  return digest && { text, digest };
}

/**
 * Reads the document of the whole package, the only one that every npm client relies on. Forgejo has none for
 * a single version.
 */
function privateRegistry({ id, host, port, path, token }: RegistryAccess): PrivateRegistry {
  return {
    source: id,
    host,
    port,
    headers: () => (token === undefined ? {} : { authorization: token.authorization() }),
    // The short form, from registries that have it.
    accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9',
    pathOf: (name) => `${path}${encoded(name)}`,
    find: (document, name, version) => {
      const versions = versionsIn(document, name);
      if (Object.hasOwn(versions, version)) return versions[version];
      throw new PluginAcquisitionError('NOT_FOUND', 'the registry does not have this version');
    },
  };
}

const read = (
  client: RemoteClient,
  { source, host, headers, accept }: Registry,
  path: string,
  call: AcquisitionCall,
) => client.json({ source, host, path, headers: { ...headers(), accept } }, call);

/** What one private registry has of a package. Reads the same document as an installation. */
export function createPackageSource(client: RemoteClient, access: RegistryAccess): PackageSource {
  const registry = privateRegistry(access);
  return {
    async describe(selection, call) {
      const { package: name } = selection;
      const versions = versionsIn(await read(client, registry, registry.pathOf(name), call), name);
      return {
        host: registry.host,
        versions: Object.entries(versions)
          // The rest of what the registry has written goes no further.
          .filter(([version]) => isRemoteSelection({ ...selection, version }))
          .map(([version, value]) => ({
            version,
            integrity: strongDigest(describedVersion(value, name, version)?.dist.integrity)?.text,
          })),
      };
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
  const { source, host, port } = registry;
  return {
    async acquire({ package: name, version }, call) {
      const document = await read(client, registry, registry.pathOf(name, version), call);
      const described = describedVersion(registry.find(document, name, version), name, version);
      if (described === undefined) throw undescribed();
      const { tarball, integrity } = described.dist;
      const published = strongDigest(integrity);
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
        published: published.digest,
        provenance: () => ({
          type: 'npm',
          registry: host,
          package: name,
          version,
          integrity: published.text,
        }),
      };
    },
  };
}
