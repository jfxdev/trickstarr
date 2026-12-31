import { isProviderError, type Clock, type Logger, type ScraperResponse } from '@trickstarr/sdk';
import type { Gardarr } from '../../application/gardarr/ports.js';
import { GardarrError, type GardarrReason } from '../../domain/gardarr.js';
import { createDialer, systemNetworkIo, type NetworkIo } from '../scraper/dialer.js';
import { createHttpClient } from '../scraper/http-client.js';
import { USER_AGENT } from '../scraper/network-runtime.js';
import { PolicyViolation } from '../scraper/violation.js';
import type { GardarrAccess } from './access.js';
import { parseCategories, parseNodes, parseTags } from './answers.js';
import { gardarrDestination } from './destination.js';

export interface GardarrClientOptions {
  readonly access: GardarrAccess;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Test substitutes for the network. */
  readonly io?: NetworkIo;
  readonly ca?: string;
  readonly timeouts?: { readonly readMs: number };
}

const TIMEOUTS = Object.freeze({ readMs: 20_000 });
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** Gardarr locks an address out for 15 minutes after five wrong tokens within five. */
const REFUSED_PAUSE_MS = 5 * 60_000;
const LOCKED_PAUSE_MS = 15 * 60_000;

type Read = 'workers' | 'categories' | 'tags';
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

  return Object.freeze<Gardarr>({
    // With the slash, because Gardarr redirects otherwise, and nothing here follows.
    nodes: () => list('workers', '/v1/workers/', parseNodes),
    categories: () => list('categories', '/v1/categories', parseCategories),
    tags: () => list('tags', '/v1/tags', parseTags),

    close() {
      closing.abort(new DOMException('The server is stopping', 'AbortError'));
    },
  });
}
