import { createFakeClock, createFakeLogger } from '@trickstarr/provider-testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createGardarrClient } from '../../src/infrastructure/gardarr/client.js';
import { BearerToken } from '../../src/infrastructure/secrets.js';
import { startFixtureNetwork, type FixtureNetwork } from '../support/fixture-network.js';
import {
  GARDARR,
  GARDARR_LAN,
  GARDARR_TOKEN,
  installGardarr,
  MOVIES,
  NODE,
  nodeId,
  type FakeGardarr,
} from '../support/gardarr.js';

let network: FixtureNetwork;
let gardarr: FakeGardarr;
beforeAll(async () => {
  network = await startFixtureNetwork([GARDARR]);
});
afterAll(() => network.close());
beforeEach(() => {
  gardarr = installGardarr(network);
});
afterEach(() => {
  network.reset();
});

function connect({
  token = GARDARR_TOKEN,
  privateAddresses = [GARDARR_LAN],
}: { token?: string; privateAddresses?: string[] } = {}) {
  const clock = createFakeClock();
  const logger = createFakeLogger();
  const client = createGardarrClient({
    access: { host: GARDARR, port: 443, privateAddresses, token: new BearerToken(token) },
    clock,
    logger,
    ...network.overrides,
    timeouts: { readMs: 2000 },
  });
  return { client, clock, logger };
}

const failing = (reason: string) => expect.objectContaining({ name: 'AppError', reason }) as Error;

describe('the client of Gardarr', () => {
  it('has fixed operations, and none that changes or removes something', () => {
    const { client } = connect();
    expect(Object.keys(client).sort()).toEqual([...['categories', 'close', 'nodes', 'tags']]);
  });

  it('reads nodes, categories and tags', async () => {
    const { client } = connect();
    gardarr.nodes.push({ uuid: nodeId(3), name: 'shed', status: 'ERRORED' });
    await expect(client.nodes()).resolves.toEqual([
      { id: NODE.id, name: 'attic', active: true },
      { id: nodeId(2), name: 'cellar', active: true },
      { id: nodeId(3), name: 'shed', active: false },
    ]);
    const categories = await client.categories();
    expect(categories).toEqual([
      {
        ...{ id: MOVIES, name: 'Movies', defaultTags: ['trickstarr', 'movie'] },
        ...{ defaultDirectories: ['/downloads/movies'], preferredNodeId: NODE.id },
        mediaType: 'movie',
      },
      {
        ...{ id: 'category-series', name: 'series', defaultTags: [], defaultDirectories: [] },
        ...{ preferredNodeId: null, mediaType: 'series' },
      },
    ]);
    await expect(client.tags()).resolves.toEqual(['4k', 'trickstarr']);
    expect(gardarr.requests()).toEqual(['GET /v1/workers/', 'GET /v1/categories', 'GET /v1/tags']);
    expect(network.connections.every(({ address }) => address === GARDARR_LAN)).toBe(true);
  });

  it('leaves out suggestions that could not be sent, and kinds that nobody searches for', async () => {
    gardarr.categories = [
      {
        ...{ id: 'c', name: 'Music', release_type: 'music', preferred_worker_id: 'nonsense' },
        default_tags: ['a,b', 'fine', 'fine', ''],
        default_directories: ['relative', '/fine', '/up/../there'],
      },
    ];
    const [category] = await connect().client.categories();
    expect(category).toMatchObject({
      ...{ defaultTags: ['fine'], defaultDirectories: ['/fine'] },
      ...{ mediaType: null, preferredNodeId: null },
    });
  });

  it.each([
    ['another shape', { nodes: [] }],
    ['a node without a UUID', [{ uuid: 'x', name: 'n', status: 'ACTIVE' }]],
    [
      'too many nodes',
      Array.from({ length: 21 }, () => ({ uuid: NODE.id, name: 'n', status: '' })),
    ],
  ])('refuses %s', async (_name, answer) => {
    gardarr.nodes = answer as never;
    const { client, logger } = connect();
    await expect(client.nodes()).rejects.toThrow(failing('GARDARR_ANSWER_INVALID'));
    expect(logger.entries).toHaveLength(1);
  });

  it('follows no redirect, and takes no page for an answer', async () => {
    const { client } = connect();
    const moved = `https://${GARDARR}/elsewhere`;
    network.routes.set(`${GARDARR}/v1/categories`, (_request, response) => {
      response.writeHead(302, { location: moved }).end();
    });
    network.routes.set(`${GARDARR}/v1/tags`, (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' }).end('<p>sign in</p>');
    });
    await expect(client.categories()).rejects.toThrow(failing('GARDARR_ANSWER_INVALID'));
    await expect(client.tags()).rejects.toThrow(failing('GARDARR_ANSWER_INVALID'));
    expect(network.paths(GARDARR)).toEqual(['/v1/categories', '/v1/tags']);
  });

  it('contacts no private address that is not listed', async () => {
    const { client } = connect({ privateAddresses: ['192.168.1.99'] });
    await expect(client.nodes()).rejects.toThrow(failing('GARDARR_UNAVAILABLE'));
    expect(network.connections).toEqual([]);
  });

  it('says that nobody is there', async () => {
    network.unreachable.add(GARDARR_LAN);
    await expect(connect().client.nodes()).rejects.toThrow(failing('GARDARR_UNAVAILABLE'));
  });

  it('does not repeat a token that was refused, because Gardarr would lock the server out', async () => {
    const { client, clock, logger } = connect({ token: 'a-token-that-is-wrong' });
    await expect(client.nodes()).rejects.toThrow(failing('GARDARR_TOKEN_REFUSED'));
    for (let time = 0; time < 5; time += 1) {
      await expect(client.categories()).rejects.toThrow(failing('GARDARR_TOKEN_REFUSED'));
    }
    expect(network.received).toHaveLength(1);
    clock.advance(5 * 60_000);
    await expect(client.nodes()).rejects.toThrow(failing('GARDARR_TOKEN_REFUSED'));
    expect(network.received).toHaveLength(2);
    expect(JSON.stringify(logger.entries)).not.toContain('a-token-that-is-wrong');
  });

  it('leaves Gardarr alone while it is locked out', async () => {
    const { client, clock } = connect();
    network.routes.set(`${GARDARR}/v1/categories`, (_request, response) => {
      response.writeHead(429).end('{}');
    });
    await expect(client.categories()).rejects.toThrow(failing('GARDARR_RATE_LIMITED'));
    clock.advance(14 * 60_000);
    await expect(client.nodes()).rejects.toThrow(
      expect.objectContaining({ reason: 'GARDARR_RATE_LIMITED', retryAfterMs: 60_000 }),
    );
    expect(network.received).toHaveLength(1);
    clock.advance(60_000);
    await expect(client.nodes()).resolves.toHaveLength(2);
  });

  it('ends what is running when it is closed', async () => {
    network.routes.set(`${GARDARR}/v1/categories`, () => undefined);
    const { client } = connect();
    const waiting = client.categories();
    waiting.catch(() => undefined);
    await expect.poll(() => network.received.length).toBe(1);
    client.close();
    await expect(waiting).rejects.toThrow(failing('GARDARR_UNAVAILABLE'));
    await expect(client.nodes()).rejects.toThrow(failing('GARDARR_BUSY'));
  });
});
