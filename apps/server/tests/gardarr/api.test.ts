import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ApiErrorBody, GardarrPresetsDto } from '../../src/contract.js';
import { API_KEY, PASSWORD } from '../../../../tests/support/env.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { basic, createApiHarness, KEY, type FakeSource } from '../support/api.js';
import { startFixtureNetwork, type FixtureNetwork } from '../support/fixture-network.js';
import {
  GARDARR,
  GARDARR_TOKEN,
  installGardarr,
  MOVIES,
  NODE,
  SETTINGS,
  type FakeGardarr,
} from '../support/gardarr.js';
import { signedIn, uiDirectory } from '../support/ui.js';

const harness = createApiHarness();
const files = uiDirectory();
let network: FixtureNetwork;
let gardarr: FakeGardarr;
beforeAll(async () => {
  network = await startFixtureNetwork([GARDARR]);
});
beforeEach(() => {
  gardarr = installGardarr(network);
});
afterEach(async () => {
  await harness.stop();
  network.reset();
});
afterAll(async () => {
  harness.remove();
  files.remove();
  await network.close();
});

const source: FakeSource = {
  id: 'one',
  find: () => ({ items: [fakeRelease('secret-reference')] }),
};

/** A server with Gardarr, and an operator. */
async function start({
  settings = { gardarr: SETTINGS },
  env = {},
}: { settings?: object; env?: NodeJS.ProcessEnv } = {}) {
  const started = await harness.start({
    sources: [source],
    settings: { ...settings },
    env: {
      TRICKSTARR_GARDARR_TOKEN: GARDARR_TOKEN,
      TRICKSTARR_DATA_DIR: join(files.directory, 'absent'),
      ...env,
    },
    uiDirectory: files.directory,
    network: network.overrides,
  });
  const { app, logs } = started;
  const { read, write } = await signedIn(app);
  const ask = async (path: string, payload?: object, headers = write) => {
    const response = await app.inject({
      method: payload === undefined ? 'GET' : 'POST',
      url: `/ui/api/${path}`,
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
    expect(response.body).not.toContain(GARDARR_TOKEN);
    expect(logs.text()).not.toContain(GARDARR_TOKEN);
    return response;
  };
  return { ...started, read, write, ask };
}
const codeOf = (response: { json(): unknown }) => (response.json() as ApiErrorBody).error.code;

describe('a server without Gardarr', () => {
  it('has no route for it, asks nobody, and says that a token is of no use', async () => {
    const { ask, logs } = await start({ settings: {} });
    expect((await ask('status')).json()).toMatchObject({ gardarr: false });
    for (const path of ['options', 'tags', 'presets']) {
      expect((await ask(`gardarr/${path}`)).statusCode, path).toBe(404);
    }
    expect(network.received).toEqual([]);
    expect(logs.text()).toContain('no section gardarr');
  });
});

describe('Gardarr in the web UI', () => {
  it('offers nodes, categories and tags, and contacts Gardarr only when asked', async () => {
    const { ask } = await start();
    expect((await ask('status')).json()).toMatchObject({ gardarr: true });
    expect(network.received).toEqual([]);
    expect((await ask('gardarr/options')).json()).toEqual({
      nodes: [
        { id: NODE.id, name: 'attic', active: true },
        { id: expect.any(String) as string, name: 'cellar', active: true },
      ],
      categories: [
        expect.objectContaining({ id: MOVIES, name: 'Movies', mediaType: 'movie' }),
        expect.objectContaining({ name: 'series', defaultTags: [] }),
      ],
    });
    expect((await ask('gardarr/tags')).json()).toEqual({ tags: ['4k', 'trickstarr'] });
    // It is expensive for Gardarr, so the answer is kept for a while.
    await ask('gardarr/tags');
    expect(gardarr.requests().filter((line) => line === 'GET /v1/tags')).toHaveLength(1);
  });

  it('is there for the session of the operator alone', async () => {
    const { read, get } = await start();
    for (const headers of [{}, KEY, { authorization: `Bearer ${API_KEY}` }, basic(PASSWORD)]) {
      expect((await get('/ui/api/gardarr/options', headers)).statusCode).toBe(401);
    }
    expect((await get('/ui/api/gardarr/options', read)).statusCode).toBe(200);
    network.received.length = 0;
    for (const path of ['/api/v1/gardarr/options', '/admin/v1/gardarr/options', '/gardarr']) {
      expect((await get(path, { ...KEY, ...basic() })).statusCode, path).toBe(404);
    }
    expect((await get('/openapi.json', basic())).body).not.toMatch(/gardarr/i);
    expect(network.received).toEqual([]);
  });

  it('shows presets, but changes none without a data directory', async () => {
    const { ask } = await start();
    const presets = (await ask('gardarr/presets')).json<GardarrPresetsDto>();
    expect(presets).toEqual({
      ...{ condition: 'ready', revision: 'none', readOnly: 'unavailable' },
      ...{ earlier: null, presets: [] },
    });
    const response = await ask('gardarr/presets/import', { revision: 'none', presets: [] });
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe('PRESETS_READ_ONLY');
  });

  it('answers with the status that belongs to the problem', async () => {
    const { ask } = await start();
    network.unreachable.add('192.168.1.30');
    const nobody = await ask('gardarr/options');
    expect([nobody.statusCode, codeOf(nobody)]).toEqual([502, 'GARDARR_UNAVAILABLE']);
  });

  it('says for how long Gardarr wants to be left alone', async () => {
    const { ask } = await start();
    network.routes.set(`${GARDARR}/v1/workers/`, (_request, response) => {
      response.writeHead(429).end('{}');
    });
    const response = await ask('gardarr/options');
    expect(response.statusCode).toBe(503);
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(800);
  });
});
