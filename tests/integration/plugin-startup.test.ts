import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication, type Application } from '@trickstarr/server';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { tgz } from '../../apps/server/tests/support/archive.js';
import { dataDirectory } from '../../apps/server/tests/support/plugin-store.js';
import { signedIn, uiDirectory } from '../../apps/server/tests/support/ui.js';
import { captureLogs, ENV } from '../support/env.js';
import { pluginDirectory, sha256 } from '../support/plugin-directory.js';
import { sampleManifestInput } from '../support/sample-provider.js';

const ui = uiDirectory();
afterAll(ui.remove);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One place for the files of all modes. Each plugin writes down its label and its process ID when it runs. */
function place() {
  const data = dataDirectory();
  const plugins = pluginDirectory();
  cleanups.push(data.remove, plugins.remove);
  const runs = join(data.base, 'runs');
  const forget = () => {
    writeFileSync(runs, '');
  };
  forget();

  const plugin = (id: string, version: string, fault: Fault = {}) => {
    const { sdk = sampleManifestInput.sdk } = fault;
    const manifest = JSON.stringify({ ...sampleManifestInput, id, version, sdk });
    const artifact = `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(runs)}, '${id}@${version} ' + process.pid + '\\n');
${fault.before ?? ''}
export default ${
      fault.provider ??
      `{
  manifest: ${manifest},
  search: async () => ({ items: [{
    ref: 'one', category: 'movie', infoHash: null, sizeBytes: null, seeders: null, provenance: {},
    metadata: { name: 'Reel of ${id}', description: null, bio: null, releaseDate: null, attributes: {} },
  }] }),
  resolve() {},
  health() {},
}`
    };`;
    const archive = tgz([
      { name: 'package/manifest.json', content: manifest },
      { name: 'package/plugin.mjs', content: artifact },
    ]);
    return { id, version, manifest, artifact, archive };
  };

  const start = async (settings: object, env: NodeJS.ProcessEnv = {}): Promise<Application> => {
    const config = join(data.base, 'trickstarr.yaml');
    writeFileSync(config, JSON.stringify({ version: 1, ...settings }));
    const application = await createApplication({
      env: {
        ...ENV,
        TRICKSTARR_CONFIG_FILE: config,
        TRICKSTARR_DATA_DIR: data.root,
        ...env,
      },
      logDestination: captureLogs().destination,
      uiDirectory: ui.directory,
    });
    cleanups.push(() => application.stop());
    return application;
  };
  const ran = () =>
    readFileSync(runs, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [label: string, pid: string]);
  /** The committed state, or nothing in manual mode, which has no store. */
  const store = () => (existsSync(data.lockfile) ? readFileSync(data.lockfile, 'utf8') : undefined);
  return { data, plugins, plugin, start, ran, forget, store };
}
type Place = ReturnType<typeof place>;
type Plugin = ReturnType<Place['plugin']>;

interface Fault {
  /** Code that runs while the module is loaded. */
  readonly before?: string;
  /** What it exports instead of a provider. */
  readonly provider?: string;
  /** The SDK that it is for, if not the present one. */
  readonly sdk?: string;
}

const alive = (pid: string): boolean => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
};
const versions = ({ registry }: Application) =>
  registry.list().map(({ manifest }) => `${manifest.id}@${manifest.version}`);

/** A mode with a healthy plugin next to one whose version 1.1.0 has the fault. */
interface Mode {
  /** Puts the plugins in place, and returns what starts the server with them. */
  prepare(place: Place, good: Plugin, before: Plugin, broken: Plugin): Promise<object>;
  /** The settings with which an operator repairs it. */
  repair(place: Place, before: Plugin): object;
}

const allow = ({ plugins }: Place, list: readonly Plugin[]) => ({
  plugins: {
    mode: 'manual',
    directory: plugins.root,
    allow: list.map(({ id, version, manifest, artifact }) =>
      plugins.install(`${id}/${version}`, manifest, artifact, id),
    ),
  },
  providers: Object.fromEntries(list.map(({ id }) => [id, { enabled: true }])),
});

const declare = ({ data }: Place, list: readonly Plugin[]) => ({
  plugins: {
    mode: 'declarative',
    bundleDirectory: data.base,
    desired: list.map(({ id, version, manifest, artifact, archive }) => {
      const path = `${id}-${version}.tgz`;
      writeFileSync(join(data.base, path), archive);
      return {
        id,
        version,
        enabled: true,
        trusted: true,
        manifestSha256: sha256(manifest),
        artifactSha256: sha256(artifact),
        archiveDigest: sha256(archive),
        source: { type: 'local', path },
      };
    }),
  },
});

const managed = { plugins: { mode: 'managed' } };

const good = (at: Place) => at.plugin('healthy', '1.0.0');
const MODES: Readonly<Record<string, Mode>> = {
  manual: {
    prepare: (at, healthy, _before, broken) => Promise.resolve(allow(at, [healthy, broken])),
    repair: (at, before) => allow(at, [good(at), before]),
  },
  declarative: {
    async prepare(at, healthy, before, broken) {
      await (await at.start(declare(at, [healthy, before]))).stop();
      return declare(at, [healthy, broken]);
    },
    repair: (at, before) => declare(at, [good(at), before]),
  },
};

const FAULTS: readonly (readonly [name: string, fault: Fault, reason: string])[] = [
  ['throws', { before: 'throw new TypeError("secret-value");' }, 'failed to load (TypeError)'],
  ['is no provider', { provider: '1' }, 'does not implement search, resolve and health'],
  ['ends before it is ready', { before: 'process.exit(0);' }, 'failed to load'],
];

async function refuses(mode: Mode, fault: Fault, reason: string) {
  const at = place();
  const before = at.plugin('sample', '1.0.0');
  const settings = await mode.prepare(at, good(at), before, at.plugin('sample', '1.1.0', fault));
  const stored = at.store();
  at.forget();

  const error: unknown = await at.start(settings).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  // Nothing is left behind once it has been refused.
  const ran = at.ran();
  expect(ran.filter(([, pid]) => alive(pid))).toEqual([]);
  // The version before did not run in its place.
  expect(ran.map(([label]) => label).sort()).toEqual(['healthy@1.0.0', 'sample@1.1.0']);
  expect(error).toMatchObject({
    code: 'PROVIDERS_INVALID',
    issues: [expect.stringContaining(`sample: ${reason}`)],
  });
  expect(JSON.stringify(error)).not.toContain('secret-value');
  expect(at.store()).toBe(stored);

  at.forget();
  const safe = await at.start(settings, { TRICKSTARR_SAFE_MODE: 'true' });
  expect(at.ran()).toEqual([]);
  await safe.stop();
  expect(versions(await at.start(mode.repair(at, before))).sort()).toEqual([
    'healthy@1.0.0',
    'sample@1.0.0',
  ]);
}

describe.each(Object.entries(MODES))('in %s mode, a start', (_name, mode) => {
  it.each(FAULTS)('is refused if a plugin %s', async (_fault, fault, reason) => {
    await refuses(mode, fault, reason);
  });
});

// Together, because each takes the whole time that a plugin has.
it('a start is refused in both modes if a plugin does not get ready in time', async () => {
  const fault = { before: 'await new Promise(() => setInterval(() => {}, 1000));' };
  await Promise.all(
    Object.values(MODES).map((mode) => refuses(mode, fault, 'failed to load (START_TIMEOUT)')),
  );
}, 60_000);

/** What an operator has installed and chosen before the server is started. No code runs for that. */
async function installed(at: Place, plugins: readonly Plugin[], sdkVersion?: string) {
  const { manager, store } = await at.data.open(sdkVersion === undefined ? {} : { sdkVersion });
  for (const { id, version, manifest, artifact } of plugins) {
    await manager.install({
      files: { manifest: Buffer.from(manifest), artifact: Buffer.from(artifact) },
      source: { type: 'local' },
      approval: { trusted: true },
    });
    await manager.selectVersion(id, version);
    await manager.enable(id);
  }
  await store.close();
}

/** The server as a client and an operator see it. */
async function seen(application: Application) {
  const { app, search } = application;
  const { read, write } = await signedIn(app);
  const plugin = async () => {
    const answer = await app.inject({ url: '/ui/api/plugins', headers: read });
    return answer.json<{ plugins: { id: string }[] }>().plugins.find(({ id }) => id === 'sample');
  };
  return {
    plugin,
    ready: async () => (await app.inject({ url: '/readyz' })).statusCode,
    page: async () => (await app.inject({ url: '/ui/' })).statusCode,
    preflight: () => app.inject({ url: '/ui/api/plugins/maintenance/preflight', headers: read }),
    change: (method: 'POST' | 'DELETE', path = '', payload?: object) =>
      app.inject({
        method,
        url: `/ui/api/plugins/sample${path}`,
        headers: write,
        ...(payload === undefined ? {} : { payload }),
      }),
    search: async () => {
      const { items, partial, providers } = await search.search(
        { query: { category: 'movie', title: 'reel' } },
        { signal: new AbortController().signal },
      );
      return {
        names: items.map(({ release }) => release.metadata.name).sort(),
        partial,
        failures: providers.flatMap(({ error }) => error?.code ?? []),
      };
    },
  };
}

/** Fits the server before as well as the present one. */
const BOTH = '>=0.2.0 <0.5.0';
const FORMER = '0.2.0';
const whole = (...names: string[]) => ({ names, partial: false, failures: [] });

async function startsWithout(fault: Fault, failure: string) {
  const at = place();
  const broken = at.plugin('sample', '1.1.0', fault);
  await installed(
    at,
    [
      at.plugin('healthy', '1.0.0', { sdk: BOTH }),
      at.plugin('sample', '1.0.0', { sdk: BOTH }),
      broken,
    ],
    fault.sdk === undefined ? undefined : FORMER,
  );
  const stored = at.store();
  const files = at.data.files();

  const server = await seen(await at.start(managed));
  await expect(server.ready()).resolves.toBe(200);
  await expect(server.page()).resolves.toBe(200);
  await expect(server.plugin()).resolves.toMatchObject({
    ...{ enabled: true, state: 'failed', failure, desiredVersion: '1.1.0', activeVersion: null },
  });
  await expect(server.search()).resolves.toEqual({
    names: ['Reel of healthy'],
    partial: true,
    failures: ['PROVIDER_STOPPED'],
  });
  // Code for another SDK never runs, and the version before does not take its place.
  const ran = at.ran();
  const expected = fault.sdk === undefined ? ['healthy@1.0.0', 'sample@1.1.0'] : ['healthy@1.0.0'];
  expect(ran.map(([label]) => label).sort()).toEqual(expected);
  expect(ran.filter(([label, pid]) => label.startsWith('sample') && alive(pid))).toEqual([]);
  // Nothing was decided for the operator.
  expect(at.store()).toBe(stored);
  expect(at.data.files()).toEqual(files);
  return { at, server };
}

describe('in managed mode, a start', () => {
  it.each([
    ['is for another SDK', { sdk: '^0.2.0' }, 'SDK_INCOMPATIBLE'],
    ['throws', { before: 'throw new TypeError("secret-value");' }, 'IMPORT_FAILED'],
    ['is no provider', { provider: '1' }, 'PLUGIN_INVALID'],
    ['ends before it is ready', { before: 'process.exit(0);' }, 'IMPORT_FAILED'],
    [
      'does not get ready in time',
      { before: 'await new Promise(() => setInterval(() => {}, 1000));' },
      'START_TIMEOUT',
    ],
  ])(
    'goes on without a plugin that %s, which can be rolled back in the web UI',
    async (_name, fault, failure) => {
      const { server } = await startsWithout(fault, failure);
      const back = await server.change('POST', '/rollback', { version: '1.0.0' });
      expect(back.statusCode, back.body).toBe(200);
      await expect(server.plugin()).resolves.toMatchObject({ state: 'active', failure: null });
      await expect(server.search()).resolves.toEqual(whole('Reel of healthy', 'Reel of sample'));
    },
    30_000,
  );

  it('lets a plugin for another SDK be disabled and enabled again, but does not run it', async () => {
    const { at, server } = await startsWithout({ sdk: '^0.2.0' }, 'SDK_INCOMPATIBLE');
    expect((await server.change('POST', '/enable')).json()).toMatchObject({
      error: { code: 'SDK_INCOMPATIBLE' },
    });
    expect((await server.change('POST', '/disable')).statusCode).toBe(200);
    await expect(server.plugin()).resolves.toMatchObject({ enabled: false, failure: null });
    await expect(server.search()).resolves.toEqual(whole('Reel of healthy'));
    expect(at.ran().map(([label]) => label)).toEqual(['healthy@1.0.0']);
  });

  it('lets it be updated to a version for the present SDK', async () => {
    const at = place();
    await installed(at, [at.plugin('sample', '1.0.0', { sdk: '^0.2.0' })], FORMER);
    const application = await at.start(managed);
    const server = await seen(application);
    // It is the only plugin, and the server is there nevertheless.
    await expect(server.ready()).resolves.toBe(200);
    await expect(server.search()).resolves.toEqual({
      ...{ names: [], partial: true, failures: ['PROVIDER_STOPPED'] },
    });
    const { archive, manifest, artifact } = at.plugin('sample', '2.0.0');
    await application.acquisition?.install(
      { type: 'local', content: archive },
      { trusted: true, archive: sha256(archive) },
    );
    const approval = {
      ...{ trusted: true, manifestSha256: sha256(manifest), artifactSha256: sha256(artifact) },
    };
    const updated = await server.change('POST', '/update', { version: '2.0.0', approval });
    expect(updated.statusCode, updated.body).toBe(200);
    await expect(server.plugin()).resolves.toMatchObject({
      ...{ state: 'active', activeVersion: '2.0.0', failure: null },
    });
    await expect(server.search()).resolves.toEqual(whole('Reel of sample'));
    expect(at.ran().map(([label]) => label)).toEqual(['sample@2.0.0']);
  });

  it('lets it be removed', async () => {
    const { at, server } = await startsWithout({ sdk: '^0.2.0' }, 'SDK_INCOMPATIBLE');
    expect((await server.change('DELETE')).statusCode).toBe(200);
    await expect(server.plugin()).resolves.toBeUndefined();
    await expect(server.search()).resolves.toEqual(whole('Reel of healthy'));
    expect(at.data.files().filter((path) => path.includes('sample'))).toEqual([]);
  });

  it('is still refused if the files of a plugin are not the approved ones', async () => {
    const at = place();
    await installed(at, [good(at), at.plugin('sample', '1.0.0')]);
    const path = at.data.files().find((name) => /sample.*plugin\.mjs$/.test(name)) ?? '';
    chmodSync(join(at.data.root, path), 0o600);
    writeFileSync(join(at.data.root, path), 'tampered');
    await expect(at.start(managed)).rejects.toMatchObject({ code: 'PLUGINS_INVALID' });
    expect(at.ran()).toEqual([]);
  });

  it('is announced by the check of the next startup', async () => {
    const at = place();
    await installed(at, [at.plugin('sample', '1.0.0', { sdk: '^0.2.0' })], FORMER);
    const safe = await seen(await at.start(managed, { TRICKSTARR_SAFE_MODE: 'true' }));
    const answer = await safe.preflight();
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.json()).toMatchObject({
      incompatible: [{ id: 'sample', version: '1.0.0', sdk: '^0.2.0' }],
    });
  });
});
