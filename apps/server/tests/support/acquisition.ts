import { createFakeLogger } from '@trickstarr/provider-testing';
import { createPluginAcquisition, type PluginManager } from '@trickstarr/server';
import { contentHasher } from '../../src/infrastructure/content-hasher.js';
import { archiveReader } from '../../src/infrastructure/plugin-sources/archive-reader.js';
import { createArtifactSources } from '../../src/infrastructure/plugin-sources/artifact-sources.js';
import type { RegistryAccess } from '../../src/infrastructure/registry-access.js';
import { systemClock } from '../../src/infrastructure/system-clock.js';
import { integrityOf, sha256Of } from './archive.js';
import { reply, type FixtureNetwork, type Handler } from './fixture-network.js';
import type { dataDirectory } from './plugin-store.js';

export const NPM = 'registry.npmjs.org';
export const GITHUB = 'api.github.com';
export const GITHUB_FILES = 'release-assets.githubusercontent.com';
export const SOURCE_HOSTS = [NPM, GITHUB, GITHUB_FILES, 'git.lan.example'];

export const npmSelection = { type: 'npm', package: '@owner/plugin', version: '1.0.0' } as const;
export const githubSelection = {
  type: 'github',
  repository: 'owner/plugin',
  tag: 'v1.0.0',
  asset: 'plugin.tgz',
} as const;

const TARBALL = '/@owner/plugin/-/plugin-1.0.0.tgz';
export const NPM_VERSION_ROUTE = `${NPM}/@owner%2Fplugin/1.0.0`;
export const NPM_TARBALL_ROUTE = `${NPM}${TARBALL}`;
export const GITHUB_RELEASE_ROUTE = `${GITHUB}/repos/owner/plugin/releases/tags/v1.0.0`;
export const GITHUB_ASSET_ROUTE = `${GITHUB}/repos/owner/plugin/releases/assets/7`;
export const GITHUB_FILE_ROUTE = `${GITHUB_FILES}/files/7`;
/** Stands for the signature in the URL that GitHub redirects to. */
export const SIGNATURE = 'secret-signature';

const json = (value: unknown) =>
  reply(200, JSON.stringify(value), { 'content-type': 'application/json' });

export function publishNpm(
  network: FixtureNetwork,
  archive: Uint8Array,
  dist: object = {},
  version: object = {},
): void {
  const described = {
    name: '@owner/plugin',
    version: '1.0.0',
    scripts: { install: 'exit 1' },
    dist: { tarball: `https://${NPM}${TARBALL}`, integrity: integrityOf(archive), ...dist },
    ...version,
  };
  network.routes.set(NPM_VERSION_ROUTE, json(described));
  network.routes.set(NPM_TARBALL_ROUTE, reply(200, Buffer.from(archive)));
}

export const FORGE = 'git.lan.example:3443';
export const FORGE_PATH = '/api/packages/owner/npm/';
const FORGE_TARBALL = `${FORGE_PATH}%40owner%2Fplugin/-/1.0.0/plugin-1.0.0.tgz`;
export const FORGE_PACKAGE_ROUTE = `${FORGE}${FORGE_PATH}@owner%2Fplugin`;
export const FORGE_TARBALL_ROUTE = `${FORGE}${FORGE_TARBALL}`;
export const forgeSelection = { ...npmSelection, registry: 'forge' } as const;

/** Lets only those pass who have the token, as Forgejo does for a private owner. */
export const guarded =
  (token: string, handler: Handler): Handler =>
  (request, response) => {
    const known = request.headers.authorization === `Bearer ${token}`;
    (known ? handler : reply(401, 'reqPackageAccess'))(request, response);
  };

/** Answers as Forgejo does: the whole package, and nothing at the path of a version. */
export function publishForge(
  network: FixtureNetwork,
  archive: Uint8Array,
  token: string,
  dist: object = {},
  described: object = {},
): void {
  const version = {
    name: '@owner/plugin',
    version: '1.0.0',
    dist: { tarball: `https://${FORGE_TARBALL_ROUTE}`, integrity: integrityOf(archive), ...dist },
  };
  network.routes.set(
    FORGE_PACKAGE_ROUTE,
    guarded(token, json({ name: '@owner/plugin', versions: { '1.0.0': version }, ...described })),
  );
  network.routes.set(FORGE_TARBALL_ROUTE, guarded(token, reply(200, Buffer.from(archive))));
}

/** Only named, never downloaded. */
export const listing = { type: 'npm', registry: 'forge', package: '@plugins/minimal' } as const;
export const LISTING_ROUTE = `${FORGE}${FORGE_PATH}@plugins%2Fminimal`;
export const ANY_INTEGRITY = `sha512-${'A'.repeat(86)}==`;

/** The document of a package with these versions. A value replaces parts of `dist`, or all of a version. */
export function describeForge(
  network: FixtureNetwork,
  token: string,
  versions: Readonly<Record<string, unknown>> | readonly string[],
  described: object = {},
): void {
  const { package: name } = listing;
  const entries = Array.isArray(versions)
    ? versions.map((version: string) => [version, {}] as const)
    : Object.entries(versions);
  const document = Object.fromEntries(
    entries.map(([version, dist]) => [
      version,
      typeof dist === 'object'
        ? {
            name,
            version,
            description: 'text of a stranger',
            dist: {
              tarball: `https://${FORGE}/minimal-${version}.tgz`,
              integrity: ANY_INTEGRITY,
              ...dist,
            },
          }
        : dist,
    ]),
  );
  network.routes.set(
    LISTING_ROUTE,
    guarded(
      token,
      json({ name, 'dist-tags': { latest: '9.9.9' }, versions: document, ...described }),
    ),
  );
}

export function publishGithub(
  network: FixtureNetwork,
  archive: Uint8Array,
  asset: object = {},
  release: object = {},
): void {
  const described = {
    tag_name: 'v1.0.0',
    assets: [
      { id: 6, name: 'other.tgz', state: 'uploaded', size: 1, digest: null },
      {
        id: 7,
        name: 'plugin.tgz',
        state: 'uploaded',
        size: archive.length,
        digest: `sha256:${sha256Of(archive)}`,
        ...asset,
      },
    ],
    ...release,
  };
  network.routes.set(GITHUB_RELEASE_ROUTE, json(described));
  network.routes.set(
    GITHUB_ASSET_ROUTE,
    reply(302, '', { location: `https://${GITHUB_FILE_ROUTE}?sig=${SIGNATURE}` }),
  );
  network.routes.set(GITHUB_FILE_ROUTE, reply(200, Buffer.from(archive)));
}

/** Everything that a running server has, except that nothing is running. */
export async function openAcquisition(
  data: ReturnType<typeof dataDirectory>,
  network: FixtureNetwork,
  options: Parameters<typeof data.open>[0] & {
    readonly timeoutMs?: number;
    readonly registries?: readonly RegistryAccess[];
    readonly wrap?: (manager: PluginManager) => PluginManager;
  } = {},
) {
  const { timeoutMs, registries = [], wrap = (same: PluginManager) => same, ...rest } = options;
  const { manager } = await data.open({ active: [], ...rest });
  const logger = createFakeLogger();
  const sources = createArtifactSources({
    ...network.overrides,
    registries,
    clock: systemClock,
    logger,
  });
  const acquisition = createPluginAcquisition({
    sources,
    archives: archiveReader,
    manager: wrap(manager),
    hasher: contentHasher,
    clock: systemClock,
    logger,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return { acquisition, manager, logger };
}
