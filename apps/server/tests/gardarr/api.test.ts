import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { ProviderError } from '@trickstarr/sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  ApiErrorBody,
  GardarrPresetsDto,
  GardarrSendRequestDto,
  SearchResponseDto,
} from '../../src/contract.js';
import { API_KEY, PASSWORD } from '../../../../tests/support/env.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { basic, createApiHarness, KEY, type FakeSource } from '../support/api.js';
import { startFixtureNetwork, type FixtureNetwork } from '../support/fixture-network.js';
import {
  GARDARR,
  GARDARR_TOKEN,
  hash,
  installGardarr,
  magnetOf,
  MOVIES,
  NODE,
  SETTINGS,
  type FakeGardarr,
} from '../support/gardarr.js';
import { fakeMagnet, fakeTorrent } from '../support/resolution.js';
import { INFO, torrentOf } from '../support/torrent.js';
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

const WANTED = hash('wanted');
const source = (get: FakeSource['get']): FakeSource => ({
  id: 'one',
  find: () => ({ items: [fakeRelease('secret-reference')] }),
  ...(get === undefined ? {} : { get }),
});

/** A server with Gardarr, an operator, and a release that they have found. */
async function start({
  get = () => fakeMagnet({ uri: magnetOf(WANTED) }),
  settings = { gardarr: SETTINGS },
  env = {},
}: { get?: FakeSource['get']; settings?: object; env?: NodeJS.ProcessEnv } = {}) {
  const started = await harness.start({
    sources: [source(get)],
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
  const search = await ask('v1/search', { query: { category: 'movie', title: 'paper' } });
  const releaseId = search.json<SearchResponseDto>().items[0]?.id ?? '';
  const request = (overrides: Partial<GardarrSendRequestDto> = {}): GardarrSendRequestDto => ({
    ...{ releaseId, infoHash: WANTED, nodeId: NODE.id, categoryId: MOVIES },
    ...{ tags: ['trickstarr'], directory: null, allowSecondCopy: false },
    ...overrides,
  });
  return { ...started, read, write, ask, request };
}
const codeOf = (response: { json(): unknown }) => (response.json() as ApiErrorBody).error.code;

describe('a server without Gardarr', () => {
  it('has no route for it, asks nobody, and says that a token is of no use', async () => {
    const { ask, logs, request } = await start({ settings: {} });
    expect((await ask('status')).json()).toMatchObject({ gardarr: false });
    for (const path of ['options', 'tags', 'presets']) {
      expect((await ask(`gardarr/${path}`)).statusCode, path).toBe(404);
    }
    expect((await ask('gardarr/torrents', request())).statusCode).toBe(404);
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
    const { app, request, read, get } = await start();
    const send = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/ui/api/gardarr/torrents', headers, payload: request() });
    expect((await send({})).statusCode).toBe(401);
    expect((await send(KEY)).statusCode).toBe(401);
    expect((await send({ authorization: `Bearer ${API_KEY}` })).statusCode).toBe(401);
    expect((await send({ ...basic(PASSWORD), 'x-trickstarr-csrf': '1' })).statusCode).toBe(401);
    // Without the token against requests from other sites.
    expect((await send(read)).statusCode).toBe(403);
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
    const { ask, request } = await start();
    gardarr.nodes[0] = { uuid: NODE.id, name: 'attic', status: 'INACTIVE' };
    const away = await ask('gardarr/torrents', request());
    expect([away.statusCode, codeOf(away)]).toEqual([409, 'GARDARR_NODE_INACTIVE']);
    const wrong = await ask('gardarr/torrents', request({ tags: ['a,b'] }));
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ error: { code: 'CHOICES_INVALID', details: ['tags'] } });
    network.unreachable.add('192.168.1.30');
    const nobody = await ask('gardarr/options');
    expect([nobody.statusCode, codeOf(nobody)]).toEqual([502, 'GARDARR_UNAVAILABLE']);
    const check = await ask('gardarr/torrents/check', { nodeId: 'x', infoHash: WANTED });
    expect([check.statusCode, codeOf(check)]).toEqual([400, 'BAD_REQUEST']);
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

describe('sending', () => {
  it('goes from a release to a torrent, without a trace of it in answer and logs', async () => {
    const { ask, request, logs } = await start();
    const response = await ask('gardarr/torrents', request());
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'sent', missingTags: [], otherCategory: false });
    expect(gardarr.added()).toEqual([
      { magnet_uri: magnetOf(WANTED), category: 'Movies', tags: ['trickstarr'] },
    ]);
    expect(logs.text()).toContain('sendToGardarr');
    for (const secret of [WANTED, 'magnet:', NODE.id, 'secret-reference']) {
      expect(logs.text()).not.toContain(secret);
    }
    const check = await ask('gardarr/torrents/check', { nodeId: NODE.id, infoHash: WANTED });
    expect(check.json()).toEqual({ status: 'already-there' });
  });

  it.each([
    ['a magnet link', { magnet: magnetOf(WANTED) }],
    ['an address', { url: 'https://files.example/reel.torrent' }],
    ['a server', { host: 'elsewhere.example' }],
  ])('takes no %s from the page', async (_name, more) => {
    const { ask, request } = await start();
    const response = await ask('gardarr/torrents', { ...request(), ...more });
    expect(response.statusCode).toBe(400);
    expect(network.received).toEqual([]);
  });

  // The schema of the SDK refuses some of these already, where the provider uses it.
  it.each([
    [
      'another torrent',
      () => fakeMagnet({ uri: magnetOf(hash('other')) }),
      [409, 'ARTIFACT_CHANGED'],
    ],
    ['torrent metadata', () => fakeTorrent(torrentOf(INFO.v1)), [422, 'ARTIFACT_NOT_MAGNET']],
    [
      'a magnet link with v2 alone',
      () => fakeMagnet({ uri: `magnet:?xt=urn:btmh:1220${'c'.repeat(64)}` }),
      [422, 'MAGNET_UNSUPPORTED'],
    ],
    [
      'a magnet link without a hash',
      () => fakeMagnet({ uri: 'magnet:?dn=reel' }),
      [502, 'INTERNAL'],
    ],
    ['an address', () => fakeMagnet({ uri: 'https://files.example/reel' }), [502, 'INTERNAL']],
    [
      'an error',
      () => {
        throw new ProviderError('NOT_FOUND', 'Gone');
      },
      [404, 'NOT_FOUND'],
    ],
  ])('stops if the plugin returns %s', async (_name, get, expected) => {
    const { ask, request } = await start({ get });
    const response = await ask('gardarr/torrents', request());
    expect([response.statusCode, codeOf(response)]).toEqual(expected);
    expect(gardarr.requests()).toEqual([]);
  });

  it('goes on when the page is closed', async () => {
    const { application, app, request, write } = await start();
    const workers = network.fallback.get(GARDARR);
    let goOn: () => void = () => undefined;
    network.routes.set(`${GARDARR}/v1/workers/`, (received, response) => {
      goOn = () => workers?.(received, response);
    });
    await application.start();
    const { port } = app.server.address() as AddressInfo;
    const leaving = new AbortController();
    const response = fetch(`http://127.0.0.1:${String(port)}/ui/api/gardarr/torrents`, {
      method: 'POST',
      headers: { ...write, 'content-type': 'application/json' },
      body: JSON.stringify(request()),
      signal: leaving.signal,
    });
    response.catch(() => undefined);
    await expect.poll(() => gardarr.requests().length).toBe(1);
    leaving.abort();
    await expect(response).rejects.toThrow();
    goOn();
    await expect.poll(() => gardarr.has(NODE.id, WANTED)).toBeDefined();
    expect(gardarr.added()).toHaveLength(1);
  });
});

describe('a provider', () => {
  it('gets no way to Gardarr, neither its settings nor the opened address', async () => {
    let seen: { keys: string[]; config: unknown; failure: unknown } | undefined;
    const { ask, request } = await start({
      get: async (_ref, context) => {
        const failure: unknown = await context.scraper
          .fetch({ host: GARDARR, path: '/v1/workers/' })
          .catch((error: unknown) => error);
        seen = { keys: Object.keys(context).sort(), config: context.config, failure };
        return fakeMagnet({ uri: magnetOf(WANTED) });
      },
    });
    // The operator sends, not the provider.
    expect((await ask('gardarr/torrents', request())).statusCode).toBe(200);
    expect(seen?.keys).toEqual(
      ['config', 'scraper', 'logger', 'clock', 'cache', 'signal', 'deadline']
        .filter((key) => key !== 'cache' || seen?.keys.includes('cache'))
        .sort(),
    );
    expect(JSON.stringify(seen)).not.toMatch(/gardarr-0f5a|192\.168/);
    expect(seen?.failure).toMatchObject({ code: 'ACCESS_DENIED' });
  });
});
