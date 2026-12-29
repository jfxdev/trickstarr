import {
  PluginAcquisitionError,
  type ArtifactSelection,
  type PackageSelection,
  type PluginAcquisitionReason,
} from '@trickstarr/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RegistryAccess } from '../../src/infrastructure/registry-access.js';
import { BearerToken } from '../../src/infrastructure/secrets.js';
import {
  describeForge,
  FORGE,
  FORGE_PACKAGE_ROUTE,
  FORGE_PATH,
  FORGE_TARBALL_ROUTE,
  forgeSelection,
  GITHUB,
  githubSelection,
  guarded,
  listing,
  LISTING_ROUTE,
  NPM,
  npmSelection,
  openAcquisition,
  publishForge,
  publishGithub,
  publishNpm,
  SOURCE_HOSTS,
} from '../support/acquisition.js';
import { integrityOf, pluginArchive, sha256Of } from '../support/archive.js';
import {
  OTHER,
  PUBLIC_ADDRESS,
  reply,
  startFixtureNetwork,
  type FixtureNetwork,
} from '../support/fixture-network.js';
import { dataDirectory, executed, pluginPackage } from '../support/plugin-store.js';

const TOKEN = 'a3f1c07e5b9d2846a3f1c07e5b9d2846a3f1c07e';
const HOST = 'git.lan.example';
const LAN = '192.168.1.20';
const archive = pluginArchive();

type Opened = Awaited<ReturnType<typeof openAcquisition>>;
let network: FixtureNetwork;
let data: ReturnType<typeof dataDirectory>;
const opened: Opened[] = [];

beforeAll(async () => {
  network = await startFixtureNetwork(SOURCE_HOSTS);
});
afterAll(() => network.close());
beforeEach(() => {
  data = dataDirectory();
});
afterEach(async () => {
  const logs = opened.flatMap(({ logger }) => logger.entries);
  for (const { acquisition, manager } of opened.splice(0)) {
    await acquisition.close();
    await manager.close();
  }
  // Whatever a test is about: the token goes to its registry and to nobody else, and not into the log.
  for (const { host, headers, url } of network.received) {
    if (host !== FORGE) expect(JSON.stringify([headers, url])).not.toContain(TOKEN);
  }
  expect(JSON.stringify(logs)).not.toContain(TOKEN);
  network.reset();
  data.remove();
  expect(executed()).toEqual([]);
});

const forge = (more: Partial<RegistryAccess> = {}): RegistryAccess => ({
  id: 'forge',
  host: HOST,
  port: 3443,
  path: FORGE_PATH,
  authentication: 'bearer',
  privateAddresses: [LAN],
  token: new BearerToken(TOKEN),
  ...more,
});
async function open(...registries: RegistryAccess[]) {
  network.dns.set(HOST, [LAN]);
  const under = await openAcquisition(data, network, {
    registries: registries.length === 0 ? [forge()] : registries,
  });
  opened.push(under);
  return under;
}
async function reasonOf(work: Promise<unknown>): Promise<string> {
  const error: unknown = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof PluginAcquisitionError)) throw new Error(`unexpected: ${String(error)}`);
  const { cause, stack = '' } = error;
  expect(`${stack} ${JSON.stringify(error)} ${String(cause)}`).not.toMatch(
    new RegExp(`${TOKEN}|https?:|git\\.lan`),
  );
  return error.reason;
}

describe('a private registry', () => {
  it('delivers a package to whoever has the token, from a private address', async () => {
    publishForge(network, archive, TOKEN);
    const { acquisition } = await open();
    const preview = await acquisition.preview(forgeSelection);
    expect(preview).toMatchObject({
      source: {
        type: 'npm',
        registry: HOST,
        package: '@owner/plugin',
        version: '1.0.0',
        integrity: integrityOf(archive),
      },
      integrity: { published: 'verified', expected: 'absent' },
      installation: 'new',
    });
    const { status } = await acquisition.install(forgeSelection, {
      trusted: true,
      archive: preview.integrity.sha512,
    });
    expect(status.plugins).toMatchObject([
      { id: 'sample', versions: [{ source: preview.source }] },
    ]);
    expect(JSON.stringify([preview, status])).not.toContain(TOKEN);
    expect(
      new Set(network.connections.map(({ address, port }) => `${address}:${String(port)}`)),
    ).toEqual(new Set([`${LAN}:3443`]));
    expect(network.received.map(({ host, headers }) => [host, headers.authorization])).toEqual(
      Array(4).fill([FORGE, `Bearer ${TOKEN}`]),
    );
  });

  it('can be used without a token', async () => {
    publishForge(network, archive, TOKEN);
    const { token, ...anonymous } = forge();
    expect(token).toBeDefined();
    const { acquisition } = await open(anonymous);
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe('SOURCE_REFUSED');
    expect(network.received[0]?.headers).not.toHaveProperty('authorization');
  });

  it('is left alone after it has refused a token', async () => {
    publishForge(network, archive, 'another-token');
    const { acquisition, logger } = await open();
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe('SOURCE_REFUSED');
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe('SOURCE_REFUSED');
    expect(network.received).toHaveLength(1);
    expect(logger.entries).toMatchObject([
      { message: 'plugin source health changed', fields: { source: 'forge' } },
      { message: 'plugin acquisition failed' },
      { message: 'plugin acquisition failed' },
    ]);
  });

  it('is never replaced by the public one, nor the other way around', async () => {
    const { acquisition } = await open();
    publishNpm(network, archive);
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe('NOT_FOUND');
    expect(network.paths(NPM)).toEqual([]);
    network.routes.clear();
    publishForge(network, archive, TOKEN);
    await expect(reasonOf(acquisition.preview(npmSelection))).resolves.toBe('NOT_FOUND');
    expect(network.paths(FORGE)).toHaveLength(1);
  });

  it('leaves the public sources as they are, also with a token for the same host', async () => {
    publishNpm(network, archive);
    publishGithub(network, archive);
    const { acquisition } = await open(forge({ host: NPM, port: 443, path: '/' }));
    await acquisition.preview(npmSelection);
    await acquisition.preview(githubSelection);
    expect(network.paths(GITHUB).length).toBeGreaterThan(0);
    expect(network.received.some(({ headers }) => 'authorization' in headers)).toBe(false);
  });

  it('gets its own token and no other', async () => {
    publishForge(network, archive, TOKEN);
    const second = forge({ id: 'second', token: new BearerToken('another-token') });
    const { acquisition } = await open(forge(), second);
    await expect(
      reasonOf(acquisition.preview({ ...forgeSelection, registry: 'second' })),
    ).resolves.toBe('SOURCE_REFUSED');
    // The refusal of one does not count for the other.
    await expect(acquisition.preview(forgeSelection)).resolves.toMatchObject({});
  });

  it.each([
    ['is not configured', 'other'],
    ['is a host', HOST],
    ['is a URL', 'https://git.lan.example/'],
    ['is the public one', 'npm'],
    ['is nothing', undefined],
  ])('has to be named by its ID; one that %s is refused', async (_name, registry) => {
    const { acquisition } = await open();
    const selection = { ...npmSelection, registry } as ArtifactSelection;
    await expect(reasonOf(acquisition.preview(selection))).resolves.toBe('SELECTION_INVALID');
    expect(network.connections).toEqual([]);
  });

  it('trusts the authorities that are given for it, and no others', async () => {
    publishForge(network, archive, TOKEN);
    const { ca } = network.overrides;
    const unrelated = await startFixtureNetwork();
    try {
      const { acquisition } = await open(
        forge({ ca }),
        forge({ id: 'second', ca: unrelated.overrides.ca }),
      );
      await expect(
        reasonOf(acquisition.preview({ ...forgeSelection, registry: 'second' })),
      ).resolves.toBe('SOURCE_UNAVAILABLE');
      // Nothing was sent before the server had proven who it is.
      expect(network.received).toEqual([]);
      await expect(acquisition.preview(forgeSelection)).resolves.toMatchObject({});
    } finally {
      await unrelated.close();
    }
  });
});

describe('integrity', () => {
  const other = pluginArchive({}, 'replaced');

  it('is required', async () => {
    for (const integrity of [undefined, 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=']) {
      publishForge(network, archive, TOKEN, { integrity });
      const { acquisition } = await open();
      await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe(
        'INTEGRITY_MISSING',
      );
      await opened.pop()?.manager.close();
    }
    expect(network.paths(FORGE)).toHaveLength(2);
  });

  it('is checked against what is published, and against what is approved', async () => {
    const { acquisition } = await open();
    const approval = { trusted: true, archive: sha256Of(archive) } as const;
    publishForge(network, other, TOKEN, { integrity: integrityOf(archive) });
    await expect(reasonOf(acquisition.install(forgeSelection, approval))).resolves.toBe(
      'DIGEST_MISMATCH',
    );
    publishForge(network, other, TOKEN);
    await expect(reasonOf(acquisition.install(forgeSelection, approval))).resolves.toBe(
      'DIGEST_MISMATCH',
    );
    expect(data.files()).toEqual([]);
  });
});

describe('what the registry says', () => {
  it.each<[string, object, object, PluginAcquisitionReason]>([
    ['another package', {}, { name: 'other' }, 'SOURCE_INVALID'],
    ['no versions', {}, { versions: undefined }, 'SOURCE_INVALID'],
    ['other versions only', {}, { versions: { '1.0.1': {} } }, 'NOT_FOUND'],
    ['a version of something else', {}, { versions: { '1.0.0': {} } }, 'SOURCE_INVALID'],
    ['a tarball elsewhere', { tarball: `https://${OTHER}/x` }, {}, 'DESTINATION_REFUSED'],
    ['a tarball over HTTP', { tarball: `http://${FORGE}/x` }, {}, 'DESTINATION_REFUSED'],
    ['a tarball on another port', { tarball: `https://${HOST}/x` }, {}, 'DESTINATION_REFUSED'],
    [
      'a tarball at a private address',
      { tarball: `https://${LAN}:3443/x` },
      {},
      'DESTINATION_REFUSED',
    ],
  ])('is refused if it is %s', async (_name, dist, described, reason) => {
    publishForge(network, archive, TOKEN, dist, described);
    const { acquisition } = await open();
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe(reason);
    expect(network.received).toHaveLength(1);
  });
});

describe('redirects', () => {
  const moved = (location: string) => guarded(TOKEN, reply(302, '', { location }));

  it.each([
    ['another host', `https://${OTHER}/plugin.tgz`],
    ['another port of the same host', `https://${HOST}/plugin.tgz`],
    ['another name below the same domain', `https://files.${FORGE}/plugin.tgz`],
    ['the public registry', `https://${NPM}/plugin.tgz`],
    ['plain HTTP', `http://${FORGE}/plugin.tgz`],
    ['a private address', `https://${LAN}:3443/plugin.tgz`],
    ['cloud metadata', 'https://169.254.169.254/latest/meta-data/'],
    ['other credentials', `https://a:b@${FORGE}/plugin.tgz`],
  ])('to %s are refused, and nobody there gets the token', async (_name, location) => {
    publishForge(network, archive, TOKEN);
    network.routes.set(FORGE_TARBALL_ROUTE, moved(location));
    const { acquisition } = await open();
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe(
      'DESTINATION_REFUSED',
    );
    expect(network.received.map(({ host }) => host)).toEqual([FORGE, FORGE]);
    expect(network.connections).toHaveLength(2);
  });

  it('are followed within the registry', async () => {
    publishForge(network, archive, TOKEN);
    network.routes.set(FORGE_TARBALL_ROUTE, moved('/files/plugin.tgz'));
    network.routes.set(`${FORGE}/files/plugin.tgz`, guarded(TOKEN, reply(200, archive)));
    const { acquisition } = await open();
    await expect(acquisition.preview(forgeSelection)).resolves.toMatchObject({
      integrity: { published: 'verified' },
    });
  });

  it('are never followed for the description', async () => {
    publishForge(network, archive, TOKEN);
    network.routes.set(FORGE_PACKAGE_ROUTE, moved(`https://${OTHER}/x`));
    const { acquisition } = await open();
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe('NOT_FOUND');
    expect(network.received).toHaveLength(1);
  });
});

describe('private addresses', () => {
  it.each<[string, readonly string[], readonly string[]]>([
    ['nothing is opened', [], [LAN]],
    ['another one is', ['192.168.1.21'], [LAN]],
    ['one of several is not', [LAN], [LAN, '192.168.1.21']],
    ['the name leads to loopback', [LAN], ['127.0.0.1']],
    ['the name leads to cloud metadata', [LAN], ['169.254.169.254']],
  ])('stay closed if %s', async (_name, privateAddresses, addresses) => {
    publishForge(network, archive, TOKEN);
    const { acquisition } = await open(forge({ privateAddresses }));
    network.dns.set(HOST, addresses);
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe(
      'DESTINATION_REFUSED',
    );
    expect(network.connections).toEqual([]);
  });

  it('are checked for every request, so a later answer cannot lead elsewhere', async () => {
    publishForge(network, archive, TOKEN);
    const { acquisition } = await open();
    const answers = [[LAN], ['10.0.0.1']];
    network.dns.set(HOST, () => answers.shift() ?? []);
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe(
      'DESTINATION_REFUSED',
    );
    expect(network.connections).toEqual([{ address: LAN, port: 3443 }]);
  });

  it('are opened for that registry only, not for the public sources or a second one', async () => {
    publishNpm(network, archive);
    publishGithub(network, archive);
    publishForge(network, archive, TOKEN);
    const { acquisition } = await open(forge(), forge({ id: 'second', privateAddresses: [] }));
    network.dns.set(NPM, [LAN]);
    network.dns.set(GITHUB, [LAN]);
    for (const selection of [
      npmSelection,
      githubSelection,
      { ...forgeSelection, registry: 'second' },
    ]) {
      await expect(reasonOf(acquisition.preview(selection))).resolves.toBe('DESTINATION_REFUSED');
    }
    expect(network.connections).toEqual([]);
  });

  it('are not needed for a registry on the internet', async () => {
    publishForge(network, archive, TOKEN);
    const { acquisition } = await open(forge({ privateAddresses: [] }));
    network.dns.set(HOST, [PUBLIC_ADDRESS]);
    await expect(acquisition.preview(forgeSelection)).resolves.toMatchObject({});
  });
});

describe('listing the versions of a package', () => {
  const versionsOf = async (acquisition: Opened['acquisition']) =>
    (await acquisition.listVersions(listing)).versions.map(({ version }) => version);

  it('asks this registry once, with its token, and gives the newest first', async () => {
    describeForge(network, TOKEN, ['0.1.9', '0.1.10', '1.0.0-rc.1', '0.2.0']);
    const { acquisition } = await open();
    const list = await acquisition.listVersions(listing);
    expect(list).toEqual({
      versions: ['1.0.0-rc.1', '0.2.0', '0.1.10', '0.1.9'].map((version) => ({
        version,
        prerelease: version === '1.0.0-rc.1',
        installable: true,
        installed: false,
      })),
      truncated: false,
    });
    expect(
      network.received.map(({ method, host, headers }) => [method, host, headers.authorization]),
    ).toEqual([['GET', FORGE, `Bearer ${TOKEN}`]]);
    expect(data.files()).toEqual([]);
  });

  it('gives the newest 100, and says that there are more', async () => {
    const all = Array.from({ length: 101 }, (_, patch) => `1.0.${String(patch)}`);
    describeForge(network, TOKEN, all.slice(1));
    const { acquisition } = await open();
    await expect(acquisition.listVersions(listing)).resolves.toMatchObject({ truncated: false });
    describeForge(network, TOKEN, all);
    const { versions, truncated } = await acquisition.listVersions(listing);
    expect(truncated).toBe(true);
    expect(versions).toHaveLength(100);
    expect([versions[0]?.version, versions[99]?.version]).toEqual(['1.0.100', '1.0.1']);
  });

  it('leaves out what could not be selected', async () => {
    describeForge(network, TOKEN, [
      ...['1.0.0', 'latest', '^1.0.0', 'v1.0.0', '1.0', '01.0.0', '1.0.0+build', ' 1.0.1', ''],
      ...['https://evil.example/', '../1.0.0', '1.0.0-<b>', `1.0.0-${'a'.repeat(128)}`],
    ]);
    const { acquisition } = await open();
    await expect(versionsOf(acquisition)).resolves.toEqual(['1.0.0']);
  });

  it('says which versions an installation would refuse for want of a digest', async () => {
    const [one, other] = [integrityOf(archive), integrityOf(Buffer.from('other'))];
    const sha1 = 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=';
    describeForge(network, TOKEN, {
      '8.0.0': { integrity: `${sha1} ${one}` },
      '7.0.0': { integrity: `${one} ${other}` },
      '6.0.0': { integrity: sha1 },
      '5.0.0': { integrity: null },
      '4.0.0': { integrity: 'sha512-short' },
      '3.0.0': { integrity: undefined },
      '2.0.0': 'not described',
      '1.0.0': { tarball: undefined },
    });
    const { acquisition } = await open();
    const { versions } = await acquisition.listVersions(listing);
    expect(versions.map(({ installable }) => installable)).toEqual([
      true,
      ...Array<boolean>(7).fill(false),
    ]);
    for (const { version, installable } of versions) {
      const reason = await reasonOf(acquisition.preview({ ...listing, version }));
      if (installable) expect(reason).toBe('NOT_FOUND');
      else expect(['INTEGRITY_MISSING', 'SOURCE_INVALID']).toContain(reason);
      // The registry gets eight requests at once, and then one each second.
      if (network.received.length > 6) break;
    }
  });

  it('knows an installed version by package, host, version and digest', async () => {
    const { acquisition, manager } = await open();
    const { package: name } = listing;
    const content = pluginPackage();
    const source = { type: 'npm', package: name, version: '1.0.0' } as const;
    await manager.install({
      files: { manifest: content.manifest, artifact: content.artifact },
      source: { ...source, registry: HOST, integrity: integrityOf(archive) },
      approval: { trusted: true },
    });
    const installed = async (dist: object) => {
      describeForge(network, TOKEN, { '1.0.1': dist, '1.0.0': dist });
      return (await acquisition.listVersions(listing)).versions.map((entry) => entry.installed);
    };
    await expect(installed({ integrity: integrityOf(archive) })).resolves.toEqual([false, true]);
    await expect(installed({})).resolves.toEqual([false, false]);
    await expect(installed({ integrity: undefined })).resolves.toEqual([false, false]);
  });

  it('does not take a version from another registry for an installed one', async () => {
    const { acquisition, manager } = await open();
    const { manifest, artifact } = pluginPackage();
    const integrity = integrityOf(archive);
    await manager.install({
      files: { manifest, artifact },
      source: { type: 'npm', registry: NPM, package: listing.package, version: '1.0.0', integrity },
      approval: { trusted: true },
    });
    describeForge(network, TOKEN, { '1.0.0': { integrity } });
    await expect(acquisition.listVersions(listing)).resolves.toMatchObject({
      versions: [{ installable: true, installed: false }],
    });
  });

  it.each<[string, () => void, PluginAcquisitionReason]>([
    [
      'refuses the token',
      () => {
        describeForge(network, 'another-token', ['1.0.0']);
      },
      'SOURCE_REFUSED',
    ],
    ['does not have the package', () => undefined, 'NOT_FOUND'],
    [
      'sends more than 2 MiB',
      () => {
        network.routes.set(LISTING_ROUTE, reply(200, Buffer.alloc(2 * 1024 * 1024 + 1)));
      },
      'TOO_LARGE',
    ],
    [
      'describes another package',
      () => {
        describeForge(network, TOKEN, ['1.0.0'], { name: '@plugins/other' });
      },
      'SOURCE_INVALID',
    ],
    [
      'does not answer with JSON',
      () => {
        network.routes.set(LISTING_ROUTE, reply(200, `<p>${TOKEN}</p>`));
      },
      'SOURCE_INVALID',
    ],
    [
      'redirects',
      () => {
        network.routes.set(LISTING_ROUTE, reply(302, '', { location: `https://${NPM}/x` }));
      },
      'NOT_FOUND',
    ],
    [
      'moved to an address that is not opened',
      () => {
        network.dns.set(HOST, ['192.168.1.99']);
      },
      'DESTINATION_REFUSED',
    ],
  ])('fails as an installation does if the registry %s', async (_name, prepare, reason) => {
    const { acquisition } = await open();
    prepare();
    await expect(reasonOf(acquisition.listVersions(listing))).resolves.toBe(reason);
    expect(network.received.every(({ host }) => host === FORGE)).toBe(true);
    expect(network.received.length).toBeLessThanOrEqual(1);
  });

  it.each<[string, object]>([
    ['is not configured', { registry: 'other' }],
    ['is the public one', { registry: 'npm' }],
    ['is not named', { registry: undefined }],
    ['is a host', { registry: HOST }],
    ['comes with a version', { version: '1.0.0' }],
    ['comes with a URL', { url: 'https://evil.example/' }],
    ['comes with a path', { package: '../../secret' }],
  ])('contacts nobody if the registry %s', async (_name, more) => {
    const { acquisition } = await open();
    const { registry, ...unnamed } = listing;
    for (const selection of [{ ...listing, ...more }, unnamed, null, 'x']) {
      await expect(
        reasonOf(acquisition.listVersions(selection as unknown as PackageSelection)),
      ).resolves.toBe('SELECTION_INVALID');
    }
    expect(registry).toBe('forge');
    expect(network.connections).toEqual([]);
  });

  it('shares its places with installations, and can be cancelled', async () => {
    network.routes.set(LISTING_ROUTE, () => undefined);
    const { acquisition } = await open();
    const controller = new AbortController();
    const waiting = [
      reasonOf(acquisition.listVersions(listing, { signal: controller.signal })),
      reasonOf(acquisition.listVersions(listing, { signal: controller.signal })),
    ];
    await expect(reasonOf(acquisition.listVersions(listing))).resolves.toBe('BUSY');
    await expect(reasonOf(acquisition.preview(forgeSelection))).resolves.toBe('BUSY');
    controller.abort();
    await expect(Promise.all(waiting)).resolves.toEqual(['CANCELLED', 'CANCELLED']);
    describeForge(network, TOKEN, ['1.0.0']);
    await expect(versionsOf(acquisition)).resolves.toEqual(['1.0.0']);
  });

  it('ends after the time that an acquisition has', async () => {
    network.routes.set(LISTING_ROUTE, () => undefined);
    network.dns.set(HOST, [LAN]);
    const under = await openAcquisition(data, network, { registries: [forge()], timeoutMs: 100 });
    opened.push(under);
    await expect(reasonOf(under.acquisition.listVersions(listing))).resolves.toBe('TIMEOUT');
  });
});
