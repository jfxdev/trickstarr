import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createApplication, type Application, type SearchResponse } from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tgz } from '../../apps/server/tests/support/archive.js';
import { dataDirectory } from '../../apps/server/tests/support/plugin-store.js';
import { captureLogs, ENV } from '../support/env.js';
import { sha256 } from '../support/plugin-directory.js';
import { executed, forgetRuns, pluginGate, recordRun } from '../support/plugin-runs.js';
import { sampleManifestInput } from '../support/sample-provider.js';

let data: ReturnType<typeof dataDirectory>;
let logs: ReturnType<typeof captureLogs>;
const started: Application[] = [];
beforeEach(() => {
  data = dataDirectory();
  logs = captureLogs();
  forgetRuns();
});
afterEach(async () => {
  pluginGate.open();
  await Promise.all(started.splice(0).map((application) => application.stop()));
  data.remove();
});

async function start(): Promise<Application> {
  const file = join(data.base, 'trickstarr.yaml');
  writeFileSync(file, 'version: 1\n');
  const application = await createApplication({
    env: {
      ...ENV,
      TRICKSTARR_CONFIG_FILE: file,
      TRICKSTARR_PLUGIN_MODE: 'managed',
      TRICKSTARR_DATA_DIR: data.root,
    },
    logDestination: logs.destination,
  });
  started.push(application);
  return application;
}
async function restart(): Promise<Application> {
  await started.pop()?.stop();
  return start();
}

/** An archive as an author publishes it. The module knows nothing about this repository. */
function release(version: string, extra = ''): Buffer {
  const manifest = JSON.stringify({
    ...sampleManifestInput,
    version,
    capabilities: {
      transports: ['http'],
      pagination: { mode: 'cursor', maxPageSize: 1 },
      searchFields: [],
    },
  });
  const plugin = `${recordRun(version)}${extra}
const metadata = { name: 'Reel ${version}', description: null, bio: null, releaseDate: null, attributes: {} };
export default {
  manifest: ${manifest},
  async search({ cursor }) {
    const page = Number(cursor ?? 0);
    const item = {
      ref: '${version}:' + page, category: 'movie', metadata,
      infoHash: null, sizeBytes: null, seeders: null, provenance: {},
    };
    return { items: [item], ...(page < 2 ? { nextCursor: String(page + 1) } : {}) };
  },
  async resolve(ref) {
    ${pluginGate.code}
    if (!ref.startsWith('${version}:')) throw new Error('issued by another version');
    return {
      type: 'magnet', uri: 'magnet:?xt=urn:btih:${'a'.repeat(40)}', category: 'movie', metadata,
      infoHash: null, expiresAt: null, provenance: {},
    };
  },
  health: async () => ({ status: 'healthy', checkedAt: 0 }),
};`;
  return tgz([
    { name: 'package/manifest.json', content: manifest },
    { name: 'package/plugin.mjs', content: plugin },
  ]);
}

async function acquire({ acquisition }: Application, archive: Buffer) {
  if (acquisition === undefined) throw new Error('not managed');
  const { plugin } = await acquisition.install(
    { type: 'local', content: archive },
    { trusted: true, archive: sha256(archive) },
  );
  return { trusted: true, expected: plugin } as const;
}
const managerOf = ({ plugins }: Application) => {
  if (plugins === undefined) throw new Error('not managed');
  return plugins;
};

const { signal } = new AbortController();
const search = (application: Application, cursor?: string) =>
  application.search.search(
    {
      query: { category: 'movie', title: 'reel', pageSize: 1 },
      ...(cursor === undefined ? {} : { cursor }),
    },
    { signal },
  );
const resolve = (application: Application, id: string) =>
  application.resolution.resolve(id, { signal });
const names = ({ items }: SearchResponse) => items.map((item) => item.release.metadata.name);
const idOf = ({ items }: SearchResponse) => items[0]?.release.id ?? '';
const failed = (code: string) => ({ ok: false, error: { code } });

/** A server that runs the first version, which was not there when it started. */
async function running(): Promise<Application> {
  const application = await start();
  await acquire(application, release('1.0.0'));
  await managerOf(application).enable('sample');
  return application;
}

/** Closes the gate, and resolves with a call that waits behind it. */
async function held(application: Application, id: string) {
  pluginGate.close();
  const call = resolve(application, id);
  await vi.waitFor(() => {
    expect(pluginGate.entered()).toBe(true);
  });
  return { call };
}

describe('an external plugin', () => {
  it('serves as soon as it is enabled, and not before', async () => {
    const application = await start();
    await acquire(application, release('1.0.0'));
    expect(executed()).toEqual([]);
    expect(application.registry.list()).toEqual([]);
    await expect(search(application)).resolves.toMatchObject({ items: [], providers: [] });
    await expect(managerOf(application).enable('sample')).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ state: 'active', active: { version: '1.0.0' }, failure: null }],
    });
    expect(names(await search(application))).toEqual(['Reel 1.0.0']);
    expect(application.sources()).toMatchObject([{ providerId: 'sample' }]);

    // It is as after a restart.
    const next = await restart();
    expect(names(await search(next))).toEqual(['Reel 1.0.0']);
    expect(executed()).toEqual(['1.0.0', '1.0.0']);
  });

  it('is updated and rolled back, and each version only sees what it has issued', async () => {
    const application = await running();
    const old = await search(application);
    expect(names(old)).toEqual(['Reel 1.0.0']);

    // The update is prepared while the first version goes on.
    const approval = await acquire(application, release('1.1.0'));
    expect(names(await search(application, old.nextCursor))).toEqual(['Reel 1.0.0']);
    await expect(
      managerOf(application).selectVersion('sample', '1.1.0', approval),
    ).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ state: 'active', active: { version: '1.1.0' }, previousVersion: '1.0.0' }],
    });
    expect(await resolve(application, idOf(old))).toMatchObject(failed('VERSION_MISMATCH'));
    await expect(search(application, old.nextCursor)).rejects.toMatchObject({
      code: 'CURSOR_MISMATCH',
    });
    // Not the page of the first version, which is still in the cache.
    const updated = await search(application);
    expect(names(updated)).toEqual(['Reel 1.1.0']);

    await managerOf(application).rollback('sample', '1.0.0');
    expect(names(await search(application))).toEqual(['Reel 1.0.0']);
    expect(await resolve(application, idOf(updated))).toMatchObject(failed('VERSION_MISMATCH'));
    // What the first version has issued is good again.
    expect(await resolve(application, idOf(old))).toMatchObject({ ok: true });
  });

  it('is updated without a search that notices more than another version', async () => {
    const application = await running();
    await acquire(application, release('1.1.0'));
    const seen = new Set<string>();
    let done = false as boolean;
    const searching = Array.from({ length: 4 }, async () => {
      for (let count = 0; !done; count += 1) {
        // Different words, so that not every answer comes from the cache.
        const answer = await application.search.search(
          { query: { category: 'movie', title: `reel ${String(count)}`, pageSize: 1 } },
          { signal },
        );
        expect(answer).toMatchObject({ partial: false, providers: [{ status: 'ok' }] });
        for (const name of names(answer)) seen.add(name);
      }
    });
    const manager = managerOf(application);
    for (let round = 0; round < 3; round += 1) {
      await manager.selectVersion('sample', '1.1.0');
      await manager.rollback('sample', '1.0.0');
    }
    done = true;
    await Promise.all(searching);
    expect([...seen].sort()).toEqual(['Reel 1.0.0', 'Reel 1.1.0']);
  });

  it('is disabled, enabled and removed while searches go on', async () => {
    const application = await running();
    const statuses = new Set<string>();
    let done = false as boolean;
    const searching = Array.from({ length: 4 }, async () => {
      for (let count = 0; !done; count += 1) {
        // Without a provider, nothing else lets anybody else have a turn.
        await setImmediate();
        const { items, providers } = await application.search.search(
          { query: { category: 'movie', title: `reel ${String(count)}`, pageSize: 1 } },
          { signal },
        );
        // It answered, it has left, or it is not there. Nothing in between.
        const [provider] = providers;
        const status = provider?.error?.code ?? provider?.status ?? 'absent';
        statuses.add(status);
        expect(items).toHaveLength(status === 'ok' ? 1 : 0);
      }
    });
    const manager = managerOf(application);
    for (let round = 0; round < 3; round += 1) {
      await manager.disable('sample');
      await manager.enable('sample');
    }
    await manager.remove('sample');
    await search(application);
    done = true;
    await Promise.all(searching);
    expect(['absent', 'ok', 'PROVIDER_STOPPED']).toEqual(expect.arrayContaining([...statuses]));
    expect(statuses).toContain('ok');
    expect(application.registry.list()).toEqual([]);
  });

  it('leaves service at once when it is disabled, and lets a running call finish', async () => {
    const application = await running();
    const id = idOf(await search(application));
    const { call } = await held(application, id);

    await expect(managerOf(application).disable('sample')).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ state: 'draining', activeCalls: 1 }],
    });
    expect(await resolve(application, id)).toMatchObject(failed('UNKNOWN_PROVIDER'));
    // Not from the cache either, where this page still is.
    await expect(search(application)).resolves.toMatchObject({ items: [], providers: [] });

    // It can come back meanwhile, in another process.
    await expect(managerOf(application).enable('sample')).resolves.toMatchObject({
      plugins: [{ state: 'active', activeCalls: 1 }],
    });
    expect(executed()).toEqual(['1.0.0', '1.0.0']);
    pluginGate.open();
    expect(await call).toMatchObject({ ok: true });
    expect(await resolve(application, id)).toMatchObject({ ok: true });
    await expect(managerOf(application).status()).resolves.toMatchObject({
      plugins: [{ state: 'active', activeCalls: 0 }],
    });
  });

  it('keeps the store to its server until the last call has ended', async () => {
    const application = await running();
    const { call } = await held(application, idOf(await search(application)));
    await managerOf(application).remove('sample');
    // Its process has read them already.
    expect(data.files().filter((path) => path.endsWith('plugin.mjs'))).toEqual([]);
    started.pop();
    let ended = false;
    const stopped = application.stop().then(() => (ended = true));
    await expect(start()).rejects.toMatchObject({ reason: 'STORE_BUSY' });
    expect(ended).toBe(false);
    pluginGate.open();
    expect(await call).toMatchObject({ ok: true });
    await stopped;
    expect((await start()).registry.list()).toEqual([]);
  });
});

describe('an update that cannot be activated', () => {
  const BROKEN = 'throw new TypeError("secret-value");';
  const failing = async (extra = BROKEN) => {
    const application = await running();
    await acquire(application, release('1.1.0', extra));
    // Its files are intact and it fits the SDK. Only running it shows the problem.
    const status = await managerOf(application).selectVersion('sample', '1.1.0');
    return { application, status };
  };
  const answer = {
    restartRequired: false,
    plugins: [
      {
        state: 'version-pending',
        desiredVersion: '1.1.0',
        previousVersion: '1.0.0',
        active: { version: '1.0.0' },
      },
    ],
  };

  it.each([
    ['throws', BROKEN, 'IMPORT_FAILED'],
    ['exits', 'process.exit(0);', 'IMPORT_FAILED'],
  ])('leaves the version before in service if it %s', async (_name, extra, failure) => {
    const { application, status } = await failing(extra);
    expect(status).toMatchObject({ ...answer, plugins: [{ ...answer.plugins[0], failure }] });
    expect(names(await search(application))).toEqual(['Reel 1.0.0']);
    expect(JSON.stringify(status)).not.toContain('secret-value');
    expect(application.sources()).toMatchObject([{ providerId: 'sample' }]);

    await expect(managerOf(application).rollback('sample', '1.0.0')).resolves.toMatchObject({
      plugins: [{ state: 'active', failure: null }],
    });
    // The process of the first version has served all the time.
    expect(executed().filter((version) => version === '1.0.0')).toHaveLength(1);
  });

  it('does not stop a start, which starts no other version instead', async () => {
    await failing();
    const before = data.files();
    const state = readFileSync(data.lockfile, 'utf8');
    const application = await restart();
    await expect(managerOf(application).status()).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ state: 'failed', failure: 'IMPORT_FAILED', active: null }],
    });
    // A search does not hide that something is missing.
    await expect(search(application)).resolves.toMatchObject({
      items: [],
      partial: true,
      providers: [{ status: 'failed', error: { code: 'PROVIDER_STOPPED' } }],
    });
    expect(data.files()).toEqual(before);
    expect(readFileSync(data.lockfile, 'utf8')).toBe(state);

    // The operator can act without another start.
    await managerOf(application).rollback('sample', '1.0.0');
    expect(names(await search(application))).toEqual(['Reel 1.0.0']);
  });

  it.each([
    ['going back', { desiredVersion: '1.0.0', previousVersion: null }, ['Reel 1.0.0']],
    ['disabling it', { enabled: false }, []],
  ])('can be repaired by %s in the lockfile, as documented', async (_name, change, expected) => {
    await failing();
    await started.pop()?.stop();
    const { plugins, ...rest } = JSON.parse(readFileSync(data.lockfile, 'utf8')) as {
      plugins: object[];
    };
    const edited = { ...rest, plugins: plugins.map((plugin) => ({ ...plugin, ...change })) };
    writeFileSync(data.lockfile, JSON.stringify(edited, null, 2));
    const application = await start();
    expect(names(await search(application))).toEqual(expected);
    // The version that failed is still there, and can be removed now.
    if (!('enabled' in change)) {
      await expect(managerOf(application).removeVersion('sample', '1.1.0')).resolves.toMatchObject({
        plugins: [{ versions: [{ version: '1.0.0' }] }],
      });
    }
  });
});
