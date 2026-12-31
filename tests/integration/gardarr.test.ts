import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication, type Application } from '@trickstarr/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  GardarrPresetDraftDto,
  GardarrPresetsDto,
  SearchResponseDto,
} from '../../apps/server/src/contract.js';
import {
  startFixtureNetwork,
  type FixtureNetwork,
} from '../../apps/server/tests/support/fixture-network.js';
import {
  GARDARR,
  GARDARR_TOKEN,
  installGardarr,
  magnetOf,
  MOVIES,
  NODE,
  OTHER_NODE,
  SETTINGS,
  type FakeGardarr,
} from '../../apps/server/tests/support/gardarr.js';
import { dataDirectory } from '../../apps/server/tests/support/plugin-store.js';
import { signedIn, uiDirectory } from '../../apps/server/tests/support/ui.js';
import { declarativeBundle } from '../support/declarative-plugin.js';
import { captureLogs, ENV } from '../support/env.js';
import { sha256 } from '../support/plugin-directory.js';

// A real plugin in a process of its own, a managed store and presets in one data directory, and a synthetic Gardarr.

const HASH = 'a'.repeat(40);
let network: FixtureNetwork;
let gardarr: FakeGardarr;
let data: ReturnType<typeof dataDirectory>;
let ui: ReturnType<typeof uiDirectory>;
let logs: ReturnType<typeof captureLogs>;
const running: Application[] = [];

beforeAll(async () => {
  network = await startFixtureNetwork([GARDARR]);
});
afterAll(() => network.close());
beforeEach(() => {
  gardarr = installGardarr(network);
  data = dataDirectory();
  ui = uiDirectory();
  logs = captureLogs();
});
afterEach(async () => {
  await Promise.all(running.splice(0).map((application) => application.stop()));
  for (const path of data.files()) {
    expect(readFileSync(join(data.root, path), 'latin1'), path).not.toContain(GARDARR_TOKEN);
  }
  expect(logs.text()).not.toContain(GARDARR_TOKEN);
  network.reset();
  ui.remove();
  data.remove();
});

async function start({ mode = 'managed', safeMode = false, configured = true } = {}) {
  const config = join(data.base, 'trickstarr.yaml');
  const token = join(data.base, 'gardarr-token');
  writeFileSync(token, `${GARDARR_TOKEN}\n`);
  writeFileSync(
    config,
    JSON.stringify({ version: 1, ...(configured ? { gardarr: SETTINGS } : {}) }),
  );
  const application = await createApplication({
    env: {
      ...ENV,
      TRICKSTARR_LOG_LEVEL: 'debug',
      TRICKSTARR_CONFIG_FILE: config,
      TRICKSTARR_DATA_DIR: data.root,
      TRICKSTARR_PLUGIN_MODE: mode,
      ...(mode === 'manual' ? { TRICKSTARR_PLUGIN_DIR: data.base } : {}),
      TRICKSTARR_SAFE_MODE: String(safeMode),
      TRICKSTARR_GARDARR_TOKEN_FILE: token,
    },
    network: network.overrides,
    uiDirectory: ui.directory,
    logDestination: logs.destination,
  });
  running.push(application);
  const { app } = application;
  const { write } = await signedIn(app);
  const call = (path: string, payload?: object, method?: 'DELETE') =>
    app.inject({
      method: method ?? (payload === undefined ? 'GET' : 'POST'),
      url: `/ui/api/${path}`,
      headers: write,
      ...(payload === undefined ? {} : { payload }),
    });
  const ask = async (...request: Parameters<typeof call>) => {
    const response = await call(...request);
    return { status: response.statusCode, body: response.json<GardarrPresetsDto>() };
  };
  return { application, call, ask };
}
async function restart(options: Parameters<typeof start>[0] = {}) {
  await running.pop()?.stop();
  return start(options);
}

const preset = (overrides: Partial<GardarrPresetDraftDto> = {}): GardarrPresetDraftDto => ({
  ...{ name: 'Movies', mediaType: 'movie', nodeId: NODE.id, categoryId: MOVIES },
  ...{ tags: ['trickstarr'], directory: null },
  ...overrides,
});

async function install({ acquisition, plugins }: Application, onSearch = '') {
  if (acquisition === undefined || plugins === undefined) throw new Error('not managed');
  const { archive } = declarativeBundle(data.base, 'sample', '1.0.0', { onSearch });
  await acquisition.install(
    { type: 'local', content: archive },
    { trusted: true, archive: sha256(archive) },
  );
  await plugins.enable('sample');
}

describe('presets in the data directory', () => {
  it('share it with the plugin store, and survive a restart', async () => {
    const { application, ask } = await start();
    const created = await ask('gardarr/presets', {
      revision: 'none',
      preset: preset(),
    });
    expect(created).toMatchObject({ status: 200, body: { readOnly: null } });
    await install(application);
    expect(data.files()).toContain('gardarr-presets.json');

    const again = await restart();
    expect(again.application.registry.list()).toHaveLength(1);
    const { body } = await again.ask('gardarr/presets');
    expect(body).toEqual(created.body);

    const [one] = body.presets;
    const changed = await again.ask(`gardarr/presets/${one?.id ?? ''}/update`, {
      revision: body.revision,
      preset: preset({ name: 'Films', nodeId: OTHER_NODE.id }),
    });
    expect(changed.body.presets).toMatchObject([{ name: 'Films', node: { name: 'cellar' } }]);
    const removed = await again.ask(
      `gardarr/presets/${one?.id ?? ''}?revision=${changed.body.revision}`,
      undefined,
      'DELETE',
    );
    expect(removed.body.presets).toEqual([]);
    const restored = await again.ask('gardarr/presets/import', {
      revision: removed.body.revision,
      presets: changed.body.presets,
    });
    expect(restored.body.presets).toEqual(changed.body.presets);
  });

  it('can be changed without a plugin store, and in safe mode', async () => {
    const { ask } = await start({ mode: 'manual' });
    const { body } = await ask('gardarr/presets', {
      revision: 'none',
      preset: preset(),
    });
    const safe = await restart({ safeMode: true });
    const second = await safe.ask('gardarr/presets', {
      revision: body.revision,
      preset: preset({ name: 'More' }),
    });
    expect(second.body.presets).toHaveLength(2);
  });

  it('are read-only for a second server, which starts without them otherwise', async () => {
    await start();
    const { ask } = await start({ mode: 'manual' });
    const { body } = await ask('gardarr/presets');
    expect(body.readOnly).toBe('busy');
    // A store cannot be shared, with or without Gardarr.
    await expect(start()).rejects.toThrow('STORE_BUSY');
    await expect(start({ configured: false })).rejects.toThrow('STORE_BUSY');
  });

  it('leave the lock to the next server, also after a start that failed', async () => {
    writeFileSync(join(data.root, 'plugins.lock.json'), '{');
    await expect(start()).rejects.toThrow('Plugin management failed');
    writeFileSync(join(data.root, 'plugins.lock.json'), '');
    const { ask } = await start({ mode: 'manual' });
    expect((await ask('gardarr/presets')).body.readOnly).toBeNull();
  });

  it('can be recovered from the page', async () => {
    writeFileSync(join(data.root, 'gardarr-presets.json'), '{');
    const { ask } = await start();
    const { body } = await ask('gardarr/presets');
    expect(body.condition).toBe('damaged');
    const recovered = await ask('gardarr/presets/recover', {
      revision: body.revision,
      from: 'nothing',
    });
    expect(recovered.body).toMatchObject({ condition: 'ready', presets: [] });
    expect(readdirSync(data.root)).toContain('gardarr-presets.damaged.json');
  });

  it('stay out of a backup of the plugins', async () => {
    const { application, ask } = await start();
    await ask('gardarr/presets', { revision: 'none', preset: preset({ name: 'Unmistakable' }) });
    await install(application);
    await restart({ safeMode: true });
    const { app } = running[0] as Application;
    const { read } = await signedIn(app);
    const backup = await app.inject({ url: '/ui/api/plugins/maintenance/backup', headers: read });
    expect(backup.statusCode).toBe(200);
    expect(backup.rawPayload.toString('latin1')).not.toContain('Unmistakable');
  });
});

describe('a release of a plugin', () => {
  it('is sent by the server, while the plugin learns nothing about Gardarr', async () => {
    const { application, call, ask } = await start();
    await install(
      application,
      `const { readdirSync, readlinkSync } = await import('node:fs');
      const files = readdirSync('/proc/self/fd').flatMap((fd) => {
        try { return [readlinkSync('/proc/self/fd/' + fd)]; } catch { return []; }
      });
      const seen = JSON.stringify({
        env: Object.keys(process.env), args: process.argv, files,
        context: Object.keys(context).sort(), config: context.config,
      });
      metadata.description = seen.replaceAll('<', '');`,
    );
    const found = await call('v1/search', { query: { category: 'movie', title: 'paper' } });
    const [release] = found.json<SearchResponseDto>().items;
    const seen = JSON.parse(release?.metadata.description ?? '{}') as Record<string, unknown>;
    expect(seen).toMatchObject({ env: [], config: {} });
    expect(seen['context']).not.toHaveLength(0);
    expect(release?.metadata.description).not.toMatch(/gardarr/i);

    const send = (infoHash: string) =>
      ask('gardarr/torrents', {
        ...{ releaseId: release?.id, infoHash, nodeId: NODE.id, categoryId: MOVIES },
        ...{ tags: ['trickstarr'], directory: null, allowSecondCopy: false },
      });
    const other = await send('b'.repeat(40));
    expect(other).toMatchObject({ status: 409, body: { error: { code: 'ARTIFACT_CHANGED' } } });
    expect(gardarr.requests()).toEqual([]);
    expect(await send(HASH)).toMatchObject({ status: 200, body: { status: 'sent' } });
    expect(gardarr.added()).toEqual([
      { magnet_uri: magnetOf(HASH), category: 'Movies', tags: ['trickstarr'] },
    ]);
  });
});
