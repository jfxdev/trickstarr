import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { FixtureNetwork, Received } from './fixture-network.js';

// A synthetic Gardarr that keeps to what version 1.5.0 does, as far as Trickstarr sees it: paths, fields, statuses,
// duplicates, and an error that says nothing about whether the torrent was added.

export const GARDARR = 'gardarr.lan.example';
export const GARDARR_LAN = '192.168.1.30';
export const GARDARR_TOKEN = 'synthetic-token-of-gardarr-0f5a';
export const SETTINGS = { url: `https://${GARDARR}`, privateAddresses: [GARDARR_LAN] };

export const nodeId = (digit: number): string =>
  `${String(digit).repeat(8)}-0000-4000-8000-000000000000`;
export const NODE = { id: nodeId(1), name: 'attic' };
export const OTHER_NODE = { id: nodeId(2), name: 'cellar' };

export const MOVIES = 'category-movies';
export const SERIES = 'category-series';

export const hash = (seed: string): string => createHash('sha1').update(seed).digest('hex');
export const magnetOf = (infoHash: string, more = ''): string =>
  `magnet:?xt=urn:btih:${infoHash}${more}`;

interface Torrent {
  readonly category: string;
  readonly tags: readonly string[];
  readonly path: string;
}

/** What happens to a request to add a torrent. */
export type AddMode =
  | 'normal'
  /** The node is away: an error, and nothing was added. */
  | 'offline'
  /** An error, although the torrent was added. */
  | 'lost'
  /** An error, because the tags failed. The torrent is there without them. */
  | 'without-tags'
  /** An error, and the torrent appears after it was asked for a few times. */
  | 'late'
  /** Added, but there is never an answer. */
  | 'silent'
  | 'rejected';

export interface FakeGardarr {
  nodes: { uuid: string; name: string; status: string }[];
  categories: Record<string, unknown>[];
  tags: { id: string; name: string; kind: string }[];
  readonly torrents: Map<string, Torrent>;
  mode: AddMode;
  /** Nodes whose lookups fail. */
  readonly broken: Set<string>;
  put(node: string, infoHash: string, torrent?: Partial<Torrent>): void;
  has(node: string, infoHash: string): Torrent | undefined;
  /** What was asked for, as `GET /v1/categories`. */
  requests(): string[];
  /** Bodies of the requests that would add something. */
  added(): Record<string, unknown>[];
}

/** Takes the place of the host `GARDARR` in the network. Call it again after a reset. */
export function installGardarr(network: FixtureNetwork): FakeGardarr {
  const torrents = new Map<string, Torrent>();
  const at = (node: string, infoHash: string) => `${node}/${infoHash}`;
  let wrongTokens = 0;
  let lookups = 0;

  const fake: FakeGardarr = {
    nodes: [
      { uuid: NODE.id, name: NODE.name, status: 'ACTIVE' },
      { uuid: OTHER_NODE.id, name: OTHER_NODE.name, status: 'ACTIVE' },
    ],
    categories: [
      {
        id: MOVIES,
        name: 'Movies',
        default_tags: ['trickstarr', 'movie'],
        default_directories: ['/downloads/movies'],
        preferred_worker_id: NODE.id,
        release_type: 'movie',
        color: '#112233',
      },
      {
        id: SERIES,
        name: 'series',
        default_tags: null,
        default_directories: null,
        preferred_worker_id: '',
        release_type: 'series',
      },
    ],
    tags: [
      { id: 't1', name: 'trickstarr', kind: 'tag' },
      { id: 't2', name: '4k', kind: 'tag' },
      { id: 's1', name: 'quality', kind: 'scope' },
    ],
    torrents,
    mode: 'normal',
    broken: new Set(),
    put: (node, infoHash, torrent = {}) =>
      void torrents.set(at(node, infoHash), {
        ...{ category: 'Movies', tags: [], path: '/downloads/movies' },
        ...torrent,
      }),
    has: (node, infoHash) => torrents.get(at(node, infoHash)),
    requests: () =>
      network.received
        .filter(({ host }) => host === GARDARR)
        .map(({ method, url }) => `${method} ${url}`),
    added: () =>
      network.received
        .filter(({ host, method }) => host === GARDARR && method !== 'GET')
        .map(({ body }) => JSON.parse(body) as Record<string, unknown>),
  };

  const answer = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
  };
  const refuse = (response: ServerResponse, status: number, message: string, more = {}) => {
    answer(response, status, { status_code: status, message, error: message, ...more });
  };
  const describe = (infoHash: string, { category, tags, path }: Torrent) => ({
    hash: infoHash,
    name: 'Synthetic torrent',
    category,
    ...(tags.length === 0 ? {} : { tags }),
    path,
    magnet_uri: magnetOf(infoHash, '&tr=https%3A%2F%2Ftracker.example%2Fpasskey'),
  });

  function add(node: string, body: string, response: ServerResponse): void {
    const { magnet_uri, category, tags, directory } = JSON.parse(body) as {
      magnet_uri: string;
      category: string;
      tags: string[];
      directory?: string;
    };
    if (tags.some((tag) => tag.includes(','))) {
      refuse(response, 400, 'tag with comma');
      return;
    }
    const infoHash = /urn:btih:([0-9a-f]{40})/.exec(magnet_uri)?.[1];
    const failed = () => {
      refuse(response, 503, 'Unable to create task on worker');
    };
    if (infoHash === undefined || fake.mode === 'offline') {
      failed();
      return;
    }
    if (fake.mode === 'rejected') {
      refuse(response, 422, 'no');
      return;
    }
    const known = fake.has(node, infoHash);
    if (known !== undefined) {
      answer(response, 200, { ...describe(infoHash, known), was_created: false });
      return;
    }
    const torrent = { category, tags, path: directory ?? '/downloads' };
    if (fake.mode === 'late') {
      lookups = 0;
      late = () => {
        fake.put(node, infoHash, torrent);
      };
      failed();
      return;
    }
    fake.put(node, infoHash, fake.mode === 'without-tags' ? { ...torrent, tags: [] } : torrent);
    if (fake.mode === 'silent') return;
    if (fake.mode !== 'normal') {
      failed();
      return;
    }
    answer(response, 200, { ...describe(infoHash, torrent), was_created: true });
  }
  let late: (() => void) | undefined;

  function handle({ method, url, headers, body }: Received, response: ServerResponse): void {
    if (wrongTokens >= 5) {
      refuse(response, 429, 'too many attempts', { retry_after_seconds: 900 });
      return;
    }
    if (headers.authorization !== `Bearer ${GARDARR_TOKEN}`) {
      wrongTokens += 1;
      refuse(response, 401, 'invalid token');
      return;
    }
    // Only the exact routes of Gardarr, so that a wrong path of the client fails here, too.
    const [, node = '', infoHash] = /^\/v1\/worker\/([^/?]+)\/task(?:\/([^/?]+))?$/.exec(url) ?? [];
    if (method === 'GET' && url === '/v1/workers/') {
      answer(response, 200, fake.nodes);
    } else if (method === 'GET' && url === '/v1/categories') {
      answer(response, 200, fake.categories);
    } else if (method === 'GET' && url === '/v1/tags') {
      answer(response, 200, fake.tags);
    } else if (!fake.nodes.some(({ uuid }) => uuid === node)) {
      refuse(response, 404, 'not found');
    } else if (method === 'POST' && infoHash === undefined) {
      add(node, body, response);
    } else if (method === 'GET' && infoHash !== undefined) {
      if (fake.broken.has(node)) {
        refuse(response, 500, 'worker does not answer');
        return;
      }
      lookups += 1;
      if (lookups > 2) late?.();
      const found = fake.has(node, infoHash);
      if (found === undefined) refuse(response, 404, 'not found');
      else answer(response, 200, describe(infoHash, found));
    } else {
      refuse(response, 405, 'method not allowed');
    }
  }

  network.dns.set(GARDARR, [GARDARR_LAN]);
  network.fallback.set(GARDARR, handle);
  return fake;
}
