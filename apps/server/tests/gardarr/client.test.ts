import { createFakeClock, createFakeLogger } from '@trickstarr/provider-testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NewTorrent } from '../../src/application/gardarr/ports.js';
import { createGardarrClient } from '../../src/infrastructure/gardarr/client.js';
import { BearerToken } from '../../src/infrastructure/secrets.js';
import { startFixtureNetwork, type FixtureNetwork } from '../support/fixture-network.js';
import {
  GARDARR,
  GARDARR_LAN,
  GARDARR_TOKEN,
  hash,
  installGardarr,
  magnetOf,
  MOVIES,
  NODE,
  nodeId,
  type FakeGardarr,
} from '../support/gardarr.js';
import { NOT_SENDABLE, WANTED } from './refused.js';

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
  addMs = 2000,
}: { token?: string; privateAddresses?: string[]; addMs?: number } = {}) {
  const clock = createFakeClock();
  const logger = createFakeLogger();
  const client = createGardarrClient({
    access: { host: GARDARR, port: 443, privateAddresses, token: new BearerToken(token) },
    clock,
    logger,
    ...network.overrides,
    timeouts: { readMs: 2000, addMs },
  });
  return { client, clock, logger };
}

const torrent = (overrides: Partial<NewTorrent> = {}): NewTorrent => ({
  magnet: magnetOf(WANTED),
  infoHash: WANTED,
  category: 'Movies',
  tags: ['trickstarr', '4k'],
  directory: null,
  ...overrides,
});
const failing = (reason: string) => expect.objectContaining({ name: 'AppError', reason }) as Error;

describe('the client of Gardarr', () => {
  it('has fixed operations, and none that changes or removes something', () => {
    const { client } = connect();
    expect(Object.keys(client).sort()).toEqual([
      ...['add', 'categories', 'close', 'find', 'nodes', 'tags'],
    ]);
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

  it('finds a torrent without its magnet link', async () => {
    gardarr.put(NODE.id, WANTED, { category: 'series', tags: ['4k'] });
    const { client } = connect();
    await expect(client.find(NODE.id, WANTED)).resolves.toEqual({
      category: 'series',
      tags: ['4k'],
    });
    await expect(client.find(NODE.id, hash('absent'))).resolves.toBeUndefined();
  });

  it.each([
    ['a node that is a path', '../../v1/token', WANTED, 'GARDARR_NODE_UNKNOWN'],
    ['a hash that is a path', NODE.id, '../../../token', 'MAGNET_UNSUPPORTED'],
    ['a hash in upper case', NODE.id, WANTED.toUpperCase(), 'MAGNET_UNSUPPORTED'],
  ])('asks nothing for %s', async (_name, node, infoHash, reason) => {
    await expect(connect().client.find(node, infoHash)).rejects.toThrow(failing(reason));
    expect(network.received).toEqual([]);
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
    await expect(client.add(NODE.id, torrent())).rejects.toThrow(failing('GARDARR_UNAVAILABLE'));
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
      await expect(client.add(NODE.id, torrent())).rejects.toThrow(
        failing('GARDARR_TOKEN_REFUSED'),
      );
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

describe('adding a torrent', () => {
  it('sends one request with the magnet link that the server has written', async () => {
    const { client, logger } = connect();
    const magnet = `magnet:?custom=1&xt=urn:btih:${WANTED.toUpperCase()}`;
    await expect(client.add(NODE.id, torrent({ magnet }))).resolves.toEqual({
      status: 'added',
      torrent: { category: 'Movies', tags: ['trickstarr', '4k'] },
    });
    expect(gardarr.requests()).toEqual([`POST /v1/worker/${NODE.id}/task`]);
    expect(gardarr.added()).toEqual([
      { magnet_uri: magnetOf(WANTED), category: 'Movies', tags: ['trickstarr', '4k'] },
    ]);
    expect(logger.entries).toEqual([]);
  });

  it('names a directory only if there is one', async () => {
    await connect().client.add(NODE.id, torrent({ directory: '/downloads/4k' }));
    expect(gardarr.added()).toMatchObject([{ directory: '/downloads/4k' }]);
  });

  it.each(NOT_SENDABLE)('sends no request for %s', async (_name, value, reason) => {
    const { client } = connect();
    const adding = client.add(NODE.id, torrent({ magnet: value as string }));
    await expect(adding).rejects.toThrow(failing(reason));
    expect(network.received).toEqual([]);
    expect(network.connections).toEqual([]);
  });

  it.each([
    ['a tag that Gardarr would split', { tags: ['a,b'] }, 'CHOICES_INVALID'],
    ['a directory that leads elsewhere', { directory: '/a/../b' }, 'CHOICES_INVALID'],
    ['a relative directory', { directory: 'downloads' }, 'CHOICES_INVALID'],
  ])('sends no request for %s', async (_name, choices, reason) => {
    await expect(connect().client.add(NODE.id, torrent(choices))).rejects.toThrow(failing(reason));
    expect(network.received).toEqual([]);
  });

  it('sends no request to a node that is none', async () => {
    await expect(connect().client.add('../token', torrent())).rejects.toThrow(
      failing('GARDARR_NODE_UNKNOWN'),
    );
    expect(network.received).toEqual([]);
  });

  it('says that the node had it before', async () => {
    gardarr.put(NODE.id, WANTED, { category: 'series', tags: ['old'] });
    await expect(connect().client.add(NODE.id, torrent())).resolves.toEqual({
      status: 'known',
      torrent: { category: 'series', tags: ['old'] },
    });
  });

  it.each(['offline', 'lost', 'without-tags', 'silent'] as const)(
    'does not know the result if Gardarr is %s, and does not repeat it',
    async (mode) => {
      gardarr.mode = mode;
      const { client, logger } = connect({ addMs: 300 });
      await expect(client.add(NODE.id, torrent())).resolves.toEqual({ status: 'unknown' });
      expect(network.received).toHaveLength(1);
      expect(JSON.stringify(logger.entries)).not.toContain(WANTED);
    },
  );

  it('does not know the result if the answer makes no sense', async () => {
    network.routes.set(`${GARDARR}/v1/worker/${NODE.id}/task`, (_request, response) => {
      response.writeHead(200).end('done');
    });
    await expect(connect().client.add(NODE.id, torrent())).resolves.toEqual({ status: 'unknown' });
  });

  it('does not know the result if the answer is about another torrent', async () => {
    let answered = WANTED;
    network.routes.set(`${GARDARR}/v1/worker/${NODE.id}/task`, (_request, response) => {
      response
        .writeHead(200)
        .end(JSON.stringify({ hash: answered, category: 'Movies', was_created: true }));
    });
    await expect(connect().client.add(NODE.id, torrent())).resolves.toMatchObject({
      status: 'added',
    });
    answered = hash('another');
    await expect(connect().client.add(NODE.id, torrent())).resolves.toEqual({ status: 'unknown' });
  });

  it('knows that nothing was added after a refusal', async () => {
    gardarr.mode = 'rejected';
    await expect(connect().client.add(NODE.id, torrent())).rejects.toThrow(
      failing('GARDARR_REJECTED'),
    );
    const { client } = connect({ token: 'a-token-that-is-wrong' });
    await expect(client.add(NODE.id, torrent())).rejects.toThrow(failing('GARDARR_TOKEN_REFUSED'));
  });
});
