import type { AdHost, BrowserScript, Clock } from '@trickstarr/sdk';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SourceFailure } from '../../application/network/failure.js';
import { Secret } from '../secrets.js';
import { abortable, HTTPS_PORT, type Dialer } from './dialer.js';
import { exchange } from './exchange.js';
import { readSingleRedirect } from './http-client.js';
import { SCANNED_CHARACTERS, type Answer } from './outcome.js';
import { isAllowedUrl, isReadMethod } from './target.js';
import type { TlsIdentity } from './tls-identity.js';
import { PolicyViolation } from './violation.js';

export interface TunnelLimits {
  /** Connections from the browser, whatever their state. */
  readonly maxConnections: number;
  /** Connections that have not yet shown the credentials. */
  readonly maxPending: number;
  /** For each of: showing the credentials, TLS with the browser, and reaching the source. */
  readonly handshakeMs: number;
}

/** Chromium opens at most 32 connections to one proxy; the rest leaves room for closing ones. */
export const TUNNEL_LIMITS: TunnelLimits = Object.freeze({
  maxConnections: 64,
  maxPending: 32,
  handshakeMs: 10_000,
});

export interface EgressProxyOptions {
  readonly dialer: Dialer;
  readonly identity: TlsIdentity;
  readonly allowedHosts: readonly string[];
  /** Exact script assets a session page may load from a separate host, as subresources only. */
  readonly scripts?: readonly BrowserScript[];
  /** Ad-host suffixes a session page may load as subresources only, never as navigation. */
  readonly adHosts?: readonly AdHost[];
  /** Requests that may be made, and bytes that may be received, by all hosts together. */
  readonly maxRequests: number;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  /** Waits until a request may leave, or rejects if it may not. */
  readonly admit: (host: string, signal: AbortSignal) => Promise<void>;
  /** Told when the page has used up what it may, so nothing it still wants will be sent. */
  readonly onExhausted: (reason: Error) => void;
  /** Interactive sessions pass only host-scoped cookies and exact-origin referers. */
  readonly session?: {
    cookies(url: string, signal: AbortSignal): Promise<ReadonlySet<string>>;
    /** Why an answer of the source ends the session, if it does. */
    refusal(answer: Answer, isDocument: boolean): Error | undefined;
    onDocumentDenied(reason: PolicyViolation): void;
  };
  readonly limits?: TunnelLimits;
  /** Replaces the system certificate authorities. For tests only. */
  readonly ca?: string | undefined;
}

export interface EgressProxy {
  /** Where the browser finds the proxy, and the credentials only this context knows. */
  access(): { readonly server: string; readonly username: string; readonly password: string };
  /** How many requests and tunnels our policy refused. */
  readonly denied: number;
  /** Permits one exact browser GET after its initiating frame and resource type were checked. */
  approveScript(url: URL): boolean;
  /** Permits one browser subresource GET to a declared ad host after the renderer vetted it. */
  approveAd(url: URL): boolean;
  /** Core-only: one approved HTTP redirect outside Chromium's allowlist, within the same budgets. */
  redirectOnce(url: URL, host: string, clock: Clock, userAgent: string): Promise<URL>;
  /** Resolves once it is known what every refusal of the source so far means. */
  judged(): Promise<void>;
  /** Resolves once every connection is closed and no request is left running. */
  close(): Promise<void>;
}

const USERNAME = 'trickstarr';

// These belong to one connection, not to the message.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const DROPPED_FROM_REQUESTS = new Set([...HOP_BY_HOP, 'host']);
// Playwright answers any challenge with the credentials of the proxy, so no source may pose one.
const DROPPED_FROM_RESPONSES = new Set([...HOP_BY_HOP, 'www-authenticate']);
const SCRIPT_DROPPED_HEADERS = new Set([...DROPPED_FROM_RESPONSES, 'set-cookie', 'set-cookie2']);
const SESSION_DROPPED_HEADERS = new Set([
  ...DROPPED_FROM_REQUESTS,
  'accept-encoding',
  'authorization',
  'cookie',
  'referer',
]);

/** Copies headers as they were written, without the ones in `dropped`. */
function copyHeaders(message: IncomingMessage, dropped: ReadonlySet<string>): string[] {
  const named = (message.headers.connection ?? '').toLowerCase().split(/\s*,\s*/);
  const { rawHeaders } = message;
  const kept: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const [name = '', value = ''] = rawHeaders.slice(i, i + 2);
    const key = name.toLowerCase();
    if (!dropped.has(key) && !named.includes(key)) kept.push(name, value);
  }
  return kept;
}

/** Whether the browser asks for the document of a window, not of a frame. */
function isDocument({ headers }: IncomingMessage): boolean {
  return headers['sec-fetch-dest'] === 'document';
}

const FRAMES: ReadonlySet<string> = new Set(['iframe', 'frame', 'embed', 'object']);

// How long to wait for the body of a refusal, which may show that it is a challenge.
const REFUSAL_WAIT_MS = 2000;

/** Whether an answer that is no refusal may hold a page all the same, whatever asked for it. */
function mayBeChallenge(request: IncomingMessage, { headers }: IncomingMessage): boolean {
  return (
    FRAMES.has(String(request.headers['sec-fetch-dest'])) ||
    /html/i.test(headers['content-type'] ?? '')
  );
}

/** Keeps the start of a body that somebody else reads. */
function collect(message: IncomingMessage): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  message.on('data', (chunk: Buffer) => {
    if (size < SCANNED_CHARACTERS) chunks.push(chunk);
    size += chunk.byteLength;
  });
  return () => Buffer.concat(chunks).toString();
}

/** The start of a body, or what has come of it when the time is over. */
function startOf(message: IncomingMessage, signal: AbortSignal): Promise<string> {
  const text = collect(message);
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve(text());
    };
    const timer = setTimeout(finish, REFUSAL_WAIT_MS);
    signal.addEventListener('abort', finish, { once: true });
    message.once('end', finish).once('error', finish).once('close', finish);
    if (signal.aborted) finish();
  });
}

function hasBody({ headers }: IncomingMessage): boolean {
  return headers['transfer-encoding'] !== undefined || (headers['content-length'] ?? '0') !== '0';
}

/**
 * The browser's only way out. One browser context uses it, with credentials of its own. It ends
 * the browser's TLS, so it sees every request, including those that request interception does not
 * report: redirects, prefetches and whatever workers or the browser itself send. Each one is
 * checked, counted and paced here, and leaves through the dialer over a connection of its own.
 */
export async function openEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const { dialer, identity, allowedHosts, maxRequests, maxBytes, admit, onExhausted, ca } = options;
  const { session } = options;
  const { maxConnections, maxPending, handshakeMs } = options.limits ?? TUNNEL_LIMITS;
  const password = randomBytes(32).toString('base64url');
  const expected = new Secret(`Basic ${Buffer.from(`${USERNAME}:${password}`).toString('base64')}`);
  const stop = new AbortController();
  const sockets = new Set<Duplex>();
  /** Ends the wait for the credentials of a connection. */
  const pending = new Map<Duplex, NodeJS.Timeout>();
  const running = new Set<Promise<void>>();
  const judgements = new Set<Promise<void>>();
  const scriptHosts = [...new Set((options.scripts ?? []).map(({ host }) => host))];
  const approvedScripts = new Map<string, number>();
  const adSuffixes = [...new Set((options.adHosts ?? []).map(({ suffix }) => suffix))];
  const approvedAds = new Map<string, number>();
  const usedRedirects = new Set<string>();
  const matchesAd = (host: string): boolean =>
    adSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  const addToken = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };
  const takeToken = (map: Map<string, number>, key: string): boolean => {
    const count = map.get(key) ?? 0;
    if (count === 0) return false;
    if (count === 1) map.delete(key);
    else map.set(key, count - 1);
    return true;
  };
  type Lane = 'host' | 'script' | 'ad';
  let requests = 0;
  let received = 0;
  let denied = 0;

  /** Dropped rather than answered, so that no refusal of ours looks like an answer of the source. */
  const deny = (socket: Duplex) => {
    denied += 1;
    socket.destroy();
  };
  const answer = (client: Duplex, status: string, ...headers: string[]) => {
    const lines = [`HTTP/1.1 ${status}`, 'connection: close', 'content-length: 0', ...headers];
    client.end(`${lines.join('\r\n')}\r\n\r\n`, () => client.destroy());
  };
  const settle = (client: Duplex) => {
    clearTimeout(pending.get(client));
    pending.delete(client);
  };

  function receive(bytes: number): void {
    received += bytes;
    if (received <= maxBytes) return;
    onExhausted(new SourceFailure('UNAVAILABLE', 'The page is too large', { impact: 'failure' }));
    stop.abort();
  }

  async function requestHeaders(
    host: string,
    request: IncomingMessage,
    signal: AbortSignal,
  ): Promise<string[]> {
    if (session === undefined) return copyHeaders(request, DROPPED_FROM_REQUESTS);
    const headers = copyHeaders(request, SESSION_DROPPED_HEADERS);
    // Request identity encoding so the proxy counts decoded bytes even before CDP attaches to a popup.
    headers.push('Accept-Encoding', 'identity');
    const referer = request.headers.referer;
    if (
      referer !== undefined &&
      URL.canParse(referer) &&
      new URL(referer).origin === `https://${host}`
    ) {
      headers.push('Referer', referer);
    }
    const cookie = request.headers.cookie;
    if (cookie !== undefined) {
      const exact = await session.cookies(`https://${host}${request.url ?? '/'}`, signal);
      const scoped = cookie
        .split(';')
        .map((part) => part.trim())
        .filter((part) => exact.has(part));
      if (scoped.length > 0) headers.push('Cookie', scoped.join('; '));
    }
    return headers;
  }

  function refusalOf(request: IncomingMessage, upstream: IncomingMessage, text = '') {
    const headers = Object.fromEntries(
      Object.entries(upstream.headers).map(([name, value]) => [name, String(value)]),
    );
    const answer = { status: upstream.statusCode ?? 0, headers, text: () => text };
    return session?.refusal(answer, isDocument(request));
  }

  /** Opens a verified connection to the source, within a time of its own, and asks it. */
  async function ask(host: string, request: IncomingMessage, signal: AbortSignal, lane: Lane) {
    const late = new AbortController();
    const timer = setTimeout(() => {
      late.abort(new Error('The source took too long to connect'));
    }, handshakeMs);
    const bounded = AbortSignal.any([signal, late.signal]);
    let socket: Socket | undefined;
    try {
      const userAgent = request.headers['user-agent'] ?? 'Trickstarr';
      // Script and ad lanes never carry the session's cookies, auth or referer to a third host.
      const headers =
        lane === 'script'
          ? ['Accept-Encoding', 'identity', 'User-Agent', userAgent]
          : lane === 'ad'
            ? [
                'Accept-Encoding',
                request.headers['accept-encoding'] ?? 'identity',
                'Accept',
                request.headers['accept'] ?? '*/*',
                'User-Agent',
                userAgent,
              ]
            : await requestHeaders(host, request, bounded);
      const hosts = lane === 'script' ? scriptHosts : lane === 'ad' ? [host] : allowedHosts;
      socket = await dialer.dial(host, hosts, bounded);
      const upstream = await exchange(
        socket,
        {
          host,
          method: request.method ?? '',
          path: request.url ?? '/',
          headers: [...['Host', host], ...headers, ...['Connection', 'close']],
        },
        {
          signal: bounded,
          ca,
          onSecure: () => {
            clearTimeout(timer);
          },
        },
      );
      return { socket, upstream };
    } catch (error) {
      socket?.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function forward(
    host: string,
    request: IncomingMessage,
    response: ServerResponse,
    lane: Lane,
  ): Promise<void> {
    const gone = new AbortController();
    response.once('close', () => {
      gone.abort();
    });
    const signal = AbortSignal.any([stop.signal, gone.signal]);
    try {
      await admit(host, signal);
    } catch (error) {
      // Unless the browser gave up on it, no later request will be admitted either.
      if (!signal.aborted) onExhausted(error as Error);
      throw error;
    }
    const { socket, upstream } = await ask(host, request, signal, lane);
    try {
      if (lane === 'script') {
        receive(Buffer.byteLength(upstream.rawHeaders.join('')));
        signal.throwIfAborted();
        const contentType = upstream.headers['content-type']
          ?.split(';', 1)[0]
          ?.trim()
          .toLowerCase();
        const encoding = upstream.headers['content-encoding']?.trim().toLowerCase();
        if (
          upstream.statusCode !== 200 ||
          (encoding !== undefined && encoding !== 'identity') ||
          !/^(?:application|text)\/(?:x-)?javascript$/u.test(contentType ?? '')
        ) {
          // Refuse just this script with an empty 502 so the browser fires `onerror` and the page
          // carries on; we never pass a redirect or a non-JS body through to the renderer.
          denied += 1;
          response.writeHead(502, { 'content-length': '0', connection: 'close' });
          response.end();
          return;
        }
        upstream.on('data', (chunk: Buffer) => {
          receive(chunk.byteLength);
        });
        response.sendDate = false;
        response.writeHead(upstream.statusCode ?? 0, upstream.statusMessage, [
          ...copyHeaders(upstream, SCRIPT_DROPPED_HEADERS),
          ...['Connection', 'close'],
        ]);
        await abortable(pipeline(upstream, response), signal);
        return;
      }
      if (lane === 'ad') {
        receive(Buffer.byteLength(upstream.rawHeaders.join('')));
        upstream.on('data', (chunk: Buffer) => {
          receive(chunk.byteLength);
        });
        response.sendDate = false;
        response.writeHead(upstream.statusCode ?? 0, upstream.statusMessage, [
          ...copyHeaders(upstream, SCRIPT_DROPPED_HEADERS),
          ...['Connection', 'close'],
        ]);
        await abortable(pipeline(upstream, response), signal);
        return;
      }
      const refused = refusalOf(request, upstream);
      const encoding = upstream.headers['content-encoding']?.trim().toLowerCase();
      if (session !== undefined && encoding !== undefined && encoding !== 'identity') {
        // A refusal stays a refusal however it is encoded, so that the source still cools down.
        onExhausted(
          refused ??
            new SourceFailure(
              'UNAVAILABLE',
              'The session received an unsupported response encoding',
              { impact: 'failure' },
            ),
        );
        stop.abort();
        return;
      }
      receive(upstream.rawHeaders.join('').length);
      upstream.on('data', (chunk: Buffer) => {
        receive(chunk.byteLength);
      });
      if (refused !== undefined && !isDocument(request)) {
        // The browser judges documents. Of the rest it does not report everything, so that is done here.
        const judging = startOf(upstream, signal).then((text) => {
          onExhausted(refusalOf(request, upstream, text) ?? refused);
          stop.abort();
        });
        judgements.add(judging);
        await judging;
        return;
      }
      if (session !== undefined && !isDocument(request) && mayBeChallenge(request, upstream)) {
        // A challenge may come with a status of success.
        const text = collect(upstream);
        upstream.once('end', () => {
          const challenge = refusalOf(request, upstream, text());
          if (challenge === undefined) return;
          onExhausted(challenge);
          stop.abort();
        });
      }
      response.sendDate = false;
      response.writeHead(upstream.statusCode ?? 0, upstream.statusMessage, [
        ...copyHeaders(upstream, DROPPED_FROM_RESPONSES),
        // One request per tunnel. Chromium silently repeats one that fails on a reused connection.
        ...['Connection', 'close'],
      ]);
      // Not left to the pipeline's own signal: on Node 24 it can stay pending if the abort comes
      // from one of its own chunks, as `receive` may cause, and cleanup would wait forever.
      await abortable(pipeline(upstream, response), signal);
    } finally {
      socket.destroy();
    }
  }

  function reserve(): SourceFailure | undefined {
    requests += 1;
    if (requests <= maxRequests) return undefined;
    const failure = new SourceFailure('UNAVAILABLE', 'The page made too many requests', {
      impact: 'failure',
    });
    onExhausted(failure);
    return failure;
  }

  function handle(request: IncomingMessage, response: ServerResponse): void {
    const client = request.socket;
    const host = request.headers.host ?? '';
    if (reserve() !== undefined) {
      client.destroy();
      return;
    }
    const deniedDocument = (reason: PolicyViolation) => {
      if (isDocument(request)) session?.onDocumentDenied(reason);
    };
    const target = request.url ?? '';
    const onAllowed = allowedHosts.includes(host);
    const approvedScript =
      !onAllowed &&
      request.method === 'GET' &&
      request.headers['sec-fetch-dest'] === 'script' &&
      !hasBody(request) &&
      takeToken(approvedScripts, host + target);
    const fetchDest = request.headers['sec-fetch-dest'];
    const approvedAd =
      !onAllowed &&
      !approvedScript &&
      isReadMethod(request.method ?? '') &&
      !hasBody(request) &&
      fetchDest !== 'document' &&
      fetchDest !== 'iframe' &&
      fetchDest !== 'frame' &&
      matchesAd(host) &&
      takeToken(approvedAds, host + target);
    const lane: Lane = approvedScript ? 'script' : approvedAd ? 'ad' : 'host';
    if (
      (!onAllowed && !approvedScript && !approvedAd) ||
      !isReadMethod(request.method ?? '') ||
      hasBody(request) ||
      !target.startsWith('/')
    ) {
      deniedDocument(new PolicyViolation('The page tried a request that is not allowed'));
      deny(client);
      return;
    }
    const work = forward(host, request, response, lane)
      .catch((error: unknown) => {
        if (error instanceof PolicyViolation) {
          denied += 1;
          deniedDocument(error);
        }
        client.destroy();
      })
      .finally(() => running.delete(work));
    running.add(work);
  }

  // Reads what is inside the tunnels. It never listens: connections are handed to it.
  const inside = createTlsServer(
    { key: identity.key, cert: identity.cert, handshakeTimeout: handshakeMs },
    handle,
  );
  inside.on('connect', (_request, socket) => {
    deny(socket);
  });
  // A WebSocket, which nothing here could govern once it is open.
  inside.on('upgrade', (_request, socket) => {
    deny(socket);
  });
  inside.on('clientError', (_error, socket) => {
    socket.destroy();
  });

  const isKnown = ({ headers }: IncomingMessage) =>
    expected.matches(headers['proxy-authorization'] ?? '');
  // Anything but a tunnel is plain HTTP, which is never allowed. A stranger's does not count: it
  // says nothing about the page.
  const refusePlain = (request: IncomingMessage, socket: Duplex) => {
    if (isKnown(request)) deny(socket);
    else socket.destroy();
  };
  const server = createServer((request) => {
    refusePlain(request, request.socket);
  });
  server.on('upgrade', refusePlain);
  server.on('clientError', (_error, socket) => {
    socket.destroy();
  });
  server.on('connection', (client: Socket) => {
    if (stop.signal.aborted || sockets.size >= maxConnections || pending.size >= maxPending) {
      client.destroy();
      return;
    }
    // Otherwise a browser that leaves before TLS has started keeps its place until the timeout.
    client.allowHalfOpen = false;
    sockets.add(client);
    pending.set(
      client,
      setTimeout(() => client.destroy(), handshakeMs),
    );
    client.on('error', () => client.destroy());
    client.once('close', () => {
      settle(client);
      sockets.delete(client);
    });
  });
  server.on('connect', (request, client, head) => {
    if (!isKnown(request)) {
      answer(
        client,
        '407 Proxy Authentication Required',
        'proxy-authenticate: Basic realm="egress"',
      );
      return;
    }
    const target = request.url ?? '';
    const suffix = `:${String(HTTPS_PORT)}`;
    const connectHost = target.endsWith(suffix) ? target.slice(0, -suffix.length) : '';
    if (
      connectHost === '' ||
      !(
        allowedHosts.includes(connectHost) ||
        scriptHosts.includes(connectHost) ||
        matchesAd(connectHost)
      )
    ) {
      denied += 1;
      answer(client, '403 Forbidden');
      return;
    }
    settle(client);
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) client.unshift(head);
    inside.emit('connection', client);
  });

  // However the render ends, nothing it started may go on.
  stop.signal.addEventListener('abort', () => {
    for (const socket of sockets) socket.destroy();
  });
  const onAbort = () => {
    stop.abort();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });
  if (options.signal.aborted) onAbort();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    access: () => ({ server: `http://127.0.0.1:${String(port)}`, username: USERNAME, password }),
    get denied() {
      return denied;
    },
    approveScript: (url) => {
      if (
        !isAllowedUrl(url, scriptHosts) ||
        url.search !== '' ||
        url.hash !== '' ||
        !(options.scripts ?? []).some(
          ({ host, path }) => host === url.hostname && path === url.pathname,
        )
      ) {
        return false;
      }
      addToken(approvedScripts, url.hostname + url.pathname);
      return true;
    },
    approveAd: (url) => {
      if (!matchesAd(url.hostname) || url.hash !== '') return false;
      addToken(approvedAds, url.hostname + url.pathname + url.search);
      return true;
    },
    redirectOnce: async (url, host, clock, userAgent) => {
      stop.signal.throwIfAborted();
      if (usedRedirects.has(url.href)) {
        throw new PolicyViolation('The published jump has already been used in this session');
      }
      usedRedirects.add(url.href);
      const exhausted = reserve();
      if (exhausted !== undefined) throw exhausted;
      await admit(host, stop.signal);
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(handshakeMs)]);
      return readSingleRedirect(url, host, {
        dialer,
        clock,
        userAgent,
        ca,
        signal,
        receive,
      });
    },
    judged: async () => {
      await Promise.all(judgements);
    },
    close: async () => {
      options.signal.removeEventListener('abort', onAbort);
      stop.abort();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await Promise.all(running);
    },
  };
}
