import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication, type Application } from '@trickstarr/server';
import { afterEach, describe, expect, it } from 'vitest';
import { tgz } from '../../apps/server/tests/support/archive.js';
import { dataDirectory } from '../../apps/server/tests/support/plugin-store.js';
import { captureLogs, ENV } from '../support/env.js';
import { pluginDirectory, sha256 } from '../support/plugin-directory.js';
import { sampleManifestInput } from '../support/sample-provider.js';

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
    const manifest = JSON.stringify({ ...sampleManifestInput, id, version });
    const artifact = `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(runs)}, '${id}@${version} ' + process.pid + '\\n');
${fault.before ?? ''}
export default ${fault.provider ?? `{ manifest: ${manifest}, search() {}, resolve() {}, health() {} }`};`;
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
  /** What the operator does, with the server in safe mode. Returns the settings for the next start. */
  repair(place: Place, safe: Application, before: Plugin): Promise<object>;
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
const managerOf = ({ plugins }: Application) => {
  if (plugins === undefined) throw new Error('not managed');
  return plugins;
};

const good = (at: Place) => at.plugin('healthy', '1.0.0');
const MODES: Readonly<Record<string, Mode>> = {
  manual: {
    prepare: (at, healthy, _before, broken) => Promise.resolve(allow(at, [healthy, broken])),
    repair: (at, _safe, before) => Promise.resolve(allow(at, [good(at), before])),
  },
  declarative: {
    async prepare(at, healthy, before, broken) {
      await (await at.start(declare(at, [healthy, before]))).stop();
      return declare(at, [healthy, broken]);
    },
    repair: (at, _safe, before) => Promise.resolve(declare(at, [good(at), before])),
  },
  managed: {
    async prepare(at, healthy, before, broken) {
      const application = await at.start(managed);
      const install = async ({ archive }: Plugin) => {
        const result = await application.acquisition?.install(
          { type: 'local', content: archive },
          { trusted: true, archive: sha256(archive) },
        );
        if (result === undefined) throw new Error('not managed');
      };
      for (const plugin of [healthy, before]) {
        await install(plugin);
        await managerOf(application).enable(plugin.id);
      }
      await install(broken);
      // The server stays up, the old version goes on, and what the operator chose is stored.
      const status = await managerOf(application).selectVersion(broken.id, broken.version);
      expect(status.plugins.find(({ id }) => id === broken.id)).toMatchObject({
        state: 'version-pending',
        desiredVersion: '1.1.0',
        active: { version: '1.0.0' },
        failure: expect.any(String) as string,
      });
      await application.stop();
      return managed;
    },
    async repair(_at, safe) {
      await managerOf(safe).rollback('sample', '1.0.0');
      return managed;
    },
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
  const files = at.data.files();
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
  // Declarative mode leaves what it has staged for its next start, without a reference to it.
  if (settings === managed) expect(at.data.files()).toEqual(files);

  at.forget();
  const safe = await at.start(settings, { TRICKSTARR_SAFE_MODE: 'true' });
  const repaired = await mode.repair(at, safe, before);
  expect(at.ran()).toEqual([]);
  await safe.stop();
  expect(versions(await at.start(repaired)).sort()).toEqual(['healthy@1.0.0', 'sample@1.0.0']);
}

describe.each(Object.entries(MODES))('in %s mode, a start', (_name, mode) => {
  it.each(FAULTS)('is refused if a plugin %s', async (_fault, fault, reason) => {
    await refuses(mode, fault, reason);
  });
});

// Together, because each takes the whole time that a plugin has.
it('a start is refused in every mode if a plugin does not get ready in time', async () => {
  const fault = { before: 'await new Promise(() => setInterval(() => {}, 1000));' };
  await Promise.all(
    Object.values(MODES).map((mode) => refuses(mode, fault, 'failed to load (START_TIMEOUT)')),
  );
}, 60_000);
