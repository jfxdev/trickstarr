import { isProviderError, type Clock, type Logger, type ScraperResponse } from '@trickstarr/sdk';
import type { Addition, Gardarr } from '../../application/gardarr/ports.js';
import { namesOf, requireMagnet } from '../../application/gardarr/magnet.js';
import {
  GardarrError,
  isInfoHash,
  isNodeId,
  problemsOfChoices,
  type GardarrReason,
} from '../../domain/gardarr.js';
import { createDialer, systemNetworkIo, type NetworkIo } from '../scraper/dialer.js';
import { createHttpClient } from '../scraper/http-client.js';
import { USER_AGENT } from '../scraper/network-runtime.js';
import { PolicyViolation } from '../scraper/violation.js';
import type { GardarrAccess } from './access.js';
import { parseCategories, parseNodes, parseTags, parseTorrent } from './answers.js';
import { gardarrDestination } from './destination.js';

export interface GardarrClientOptions {
  readonly access: GardarrAccess;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Test substitutes for the network. */
  readonly io?: NetworkIo;
  readonly ca?: string;
  readonly timeouts?: { readonly readMs: number; readonly addMs: number };
}

/** Gardarr ends its answer after 60 seconds, and usually needs less than four. */
const TIMEOUTS = Object.freeze({ readMs: 20_000, addMs: 45_000 });
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** Gardarr locks an address out for 15 minutes after five wrong tokens within five. */
const REFUSED_PAUSE_MS = 5 * 60_000;
const LOCKED_PAUSE_MS = 15 * 60_000;

type Read = 'workers' | 'categories' | 'tags' | 'task';
interface Pause {
  readonly until: number;
  readonly reason: GardarrReason;
  readonly message: string;
}

const REFUSED = 'Gardarr has refused the token of Trickstarr';

const answerOf = ({ body }: ScraperResponse): unknown => {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown;
  } catch {
    // Parser messages quote what was sent.
    return undefined;
  }
};

/**
 * The only code that talks to Gardarr. Each method is one request with a fixed method and path. There is none for
 * another path, and none that changes or removes a torrent, although the token could.
 */
export function createGardarrClient(options: GardarrClientOptions): Gardarr {
  const { access, clock, logger, io = systemNetworkIo, ca, timeouts = TIMEOUTS } = options;
  const { host, token } = access;
  const http = createHttpClient({
    dialer: createDialer(io, gardarrDestination(access)),
    clock,
    userAgent: USER_AGENT,
    maxResponseBytes: MAX_ANSWER_BYTES,
    maxRedirects: 0,
    returnRedirects: true,
    ...(ca === undefined ? {} : { ca }),
  });
  const closing = new AbortController();
  let pause: Pause | undefined;

  const callFor = (timeoutMs: number) => ({
    allowedHosts: [host],
    signal: AbortSignal.any([closing.signal, AbortSignal.timeout(timeoutMs)]),
    deadline: clock.now() + timeoutMs,
    pace: () => Promise.resolve(),
  });
  const headers = () => ({ accept: 'application/json', authorization: token.authorization() });

  function assertWelcome(): void {
    if (closing.signal.aborted) throw new GardarrError('GARDARR_BUSY', 'The server is stopping');
    if (pause === undefined) return;
    const { until, reason, message } = pause;
    const retryAfterMs = until - clock.now();
    if (retryAfterMs > 0) throw new GardarrError(reason, message, { retryAfterMs });
    pause = undefined;
  }

  /** What a refusal means for the next requests. `undefined` if the error is none. */
  function refusalOf(error: unknown): GardarrError | undefined {
    if (error instanceof PolicyViolation) {
      // Our own, before anything was sent.
      return new GardarrError(
        'GARDARR_UNAVAILABLE',
        'The name of Gardarr leads to an address that is not configured',
      );
    }
    if (!isProviderError(error)) return undefined;
    if (error.code === 'RATE_LIMITED') {
      const retryAfterMs = Math.max(error.retry?.retryAfterMs ?? 0, LOCKED_PAUSE_MS);
      const message = 'Gardarr accepts no more requests for now';
      pause = { until: clock.now() + retryAfterMs, reason: 'GARDARR_RATE_LIMITED', message };
      return new GardarrError('GARDARR_RATE_LIMITED', message, { retryAfterMs });
    }
    return error.code === 'ACCESS_DENIED'
      ? new GardarrError('GARDARR_TOKEN_REFUSED', REFUSED)
      : undefined;
  }

  async function read(what: Read, path: string): Promise<ScraperResponse> {
    assertWelcome();
    try {
      return await http({ host, path, headers: headers() }, callFor(timeouts.readMs));
    } catch (error) {
      const refusal = refusalOf(error);
      logger.warn('Gardarr did not answer', { what, code: refusal?.reason ?? 'UNAVAILABLE' });
      if (refusal?.reason === 'GARDARR_TOKEN_REFUSED') {
        const until = clock.now() + REFUSED_PAUSE_MS;
        pause = { until, reason: refusal.reason, message: REFUSED };
      }
      throw refusal ?? new GardarrError('GARDARR_UNAVAILABLE', 'Gardarr could not be reached');
    }
  }

  async function list<T>(
    what: Read,
    path: string,
    parse: (value: unknown) => T | undefined,
  ): Promise<T> {
    const response = await read(what, path);
    const parsed = response.status === 200 ? parse(answerOf(response)) : undefined;
    if (parsed !== undefined) return parsed;
    logger.warn('Gardarr gave an unexpected answer', { what, status: response.status });
    throw new GardarrError('GARDARR_ANSWER_INVALID', 'Gardarr gave an unexpected answer');
  }

  function assertNode(nodeId: string): void {
    if (!isNodeId(nodeId)) throw new GardarrError('GARDARR_NODE_UNKNOWN', 'No such node');
  }

  return Object.freeze<Gardarr>({
    // With the slash, because Gardarr redirects otherwise, and nothing here follows.
    nodes: () => list('workers', '/v1/workers/', parseNodes),
    categories: () => list('categories', '/v1/categories', parseCategories),
    tags: () => list('tags', '/v1/tags', parseTags),

    async find(nodeId, infoHash) {
      assertNode(nodeId);
      if (!isInfoHash(infoHash)) throw new GardarrError('MAGNET_UNSUPPORTED', 'Not an info hash');
      const response = await read('task', `/v1/worker/${nodeId}/task/${infoHash}`);
      if (response.status === 404) return undefined;
      const found = response.status === 200 ? parseTorrent(answerOf(response)) : undefined;
      if (found?.hash !== infoHash) {
        throw new GardarrError('GARDARR_ANSWER_INVALID', 'Gardarr gave an unexpected answer');
      }
      return { category: found.category, tags: found.tags };
    },

    async add(nodeId, { magnet, infoHash, category, tags, directory }): Promise<Addition> {
      // Right before the request, and for every caller. Nothing that is refused here is ever sent.
      const { uri, infoHashes } = requireMagnet(magnet, infoHash);
      assertNode(nodeId);
      const fields = problemsOfChoices({ tags, directory });
      if (fields.length > 0) {
        throw new GardarrError('CHOICES_INVALID', 'Not all choices are valid', { fields });
      }
      assertWelcome();
      let response: ScraperResponse;
      try {
        response = await http(
          {
            host,
            path: `/v1/worker/${nodeId}/task`,
            method: 'POST',
            headers: headers(),
            body: {
              type: 'json',
              value: {
                magnet_uri: uri,
                category,
                tags: [...tags],
                ...(directory === null ? {} : { directory }),
              },
            },
          },
          callFor(timeouts.addMs),
        );
      } catch (error) {
        const refusal = refusalOf(error);
        logger.warn('Gardarr did not confirm a torrent', { code: refusal?.reason ?? 'UNKNOWN' });
        if (refusal !== undefined) throw refusal;
        // 503 covers a node that is offline as well as a torrent that was added without its tags.
        return { status: 'unknown' };
      }
      const { status } = response;
      if (status === 200) {
        const added = parseTorrent(answerOf(response));
        // An answer about another torrent says nothing about this one, which may have been added all the same.
        if (added === undefined || !namesOf(infoHashes).includes(added.hash)) {
          return { status: 'unknown' };
        }
        return {
          status: added.wasCreated ? 'added' : 'known',
          torrent: { category: added.category, tags: added.tags },
        };
      }
      logger.warn('Gardarr did not take a torrent', { status });
      if (status === 408 || status < 300) return { status: 'unknown' };
      throw new GardarrError('GARDARR_REJECTED', 'Gardarr has refused the torrent');
    },

    close() {
      closing.abort(new DOMException('The server is stopping', 'AbortError'));
    },
  });
}
