import { ProviderError } from '@trickstarr/sdk';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { DiagnosticResultDto, DiagnosticStatusDto } from '../../src/contract.js';
import { fakeRelease } from '../../../../tests/support/fake-executor.js';
import { SAMPLE_HOST } from '../../../../tests/support/sample-provider.js';
import { basic, createApiHarness, KEY } from '../support/api.js';
import { reply, startFixtureNetwork } from '../support/fixture-network.js';
import { signedIn, uiDirectory } from '../support/ui.js';

const { start, stop, remove } = createApiHarness();
const files = uiDirectory();
afterEach(stop);
afterAll(() => {
  remove();
  files.remove();
});

const UI = '/ui/api/diagnostics/sample';
const API = '/admin/v1/diagnostics/sample';
const CSRF = { 'x-trickstarr-csrf': '1' };
const HEALTH = { action: 'health' };
const SEARCH = { action: 'search', title: 'Synthetic Paper', category: 'movie' };
const RESET = { action: 'reset' };

describe('diagnostics HTTP entry points', () => {
  it('separates the password, API key and session and verifies CSRF before running', async () => {
    const find = vi.fn(() => ({ items: [] }));
    const { app, get, post } = await start({
      uiDirectory: files.directory,
      sources: [{ id: 'sample', find }],
    });
    expect((await get(API)).statusCode).toBe(401);
    expect((await get(UI, basic())).statusCode).toBe(401);
    expect((await get(UI)).statusCode).toBe(401);
    expect((await get(API, basic())).statusCode).toBe(200);
    expect((await post(API, SEARCH, basic())).statusCode).toBe(403);
    expect(
      (await post(API, SEARCH, { ...basic(), ...CSRF, 'sec-fetch-site': 'cross-site' })).statusCode,
    ).toBe(403);

    const session = await signedIn(app);
    expect((await get(API, session.read)).statusCode).toBe(401);
    expect((await get(UI, session.read)).statusCode).toBe(200);
    expect((await post(UI, SEARCH, session.read)).statusCode).toBe(403);
    expect(
      (await post(UI, SEARCH, { ...session.write, 'sec-fetch-site': 'cross-site' })).statusCode,
    ).toBe(403);
    expect(find).not.toHaveBeenCalled();
    const valid = await post(UI, SEARCH, session.write);
    expect(valid.json<DiagnosticResultDto>()).toEqual({ kind: 'search', count: 0, hasMore: false });
    expect(find).toHaveBeenCalledOnce();
  });

  it('exposes bounded results, lifecycle and redacted history with no-store', async () => {
    const fixtureSecret = 'fixture-private-token';
    const { get, post, logs } = await start({
      sources: [
        {
          id: 'sample',
          find: ({ title }) => {
            if (title === 'bad')
              throw new ProviderError('PARSE_FAILED', `<html>${fixtureSecret}</html>`);
            return { items: [fakeRelease(fixtureSecret)] };
          },
        },
        { id: 'off', enabled: false },
      ],
    });
    const auth = { ...basic(), ...CSRF };
    expect(
      (await post(API, { ...SEARCH, url: 'https://elsewhere.example' }, auth)).statusCode,
    ).toBe(400);
    expect((await post(API, { ...SEARCH, title: 'a'.repeat(4200) }, auth)).statusCode).toBe(413);
    expect((await post(API, { ...SEARCH, cursor: 'other-page' }, auth)).statusCode).toBe(400);
    expect((await get(API.replace('/sample', '/missing'), basic())).statusCode).toBe(404);
    expect((await post(API.replace('/sample', '/missing'), HEALTH, auth)).statusCode).toBe(404);
    expect(
      (await post(API.replace('/sample', '/off'), HEALTH, auth)).json<DiagnosticResultDto>(),
    ).toMatchObject({ kind: 'failure', code: 'PROVIDER_DISABLED' });
    expect((await post(API, HEALTH, auth)).json<DiagnosticResultDto>()).toMatchObject({
      kind: 'health',
      status: 'healthy',
    });
    expect((await post(API, SEARCH, auth)).json<DiagnosticResultDto>()).toEqual({
      kind: 'search',
      count: 1,
      hasMore: false,
    });
    const failure = await post(API, { ...SEARCH, title: 'bad' }, auth);
    expect(failure.json<DiagnosticResultDto>()).toMatchObject({
      kind: 'failure',
      code: 'PARSE_FAILED',
    });

    const response = await get(API, basic());
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json<DiagnosticStatusDto>()).toMatchObject({
      lifecycle: 'ready',
      manifestValid: true,
      errors: [{ operation: 'search', code: 'PARSE_FAILED' }],
      metrics: [
        { operation: 'search', count: 2, succeeded: 1 },
        { operation: 'resolve', count: 0, succeeded: 0 },
        { operation: 'health', count: 1, succeeded: 1 },
      ],
    });
    for (const value of [response.body, failure.body, logs.text()]) {
      expect(value).not.toContain(fixtureSecret);
      expect(value).not.toContain('<html>');
    }
    expect((await get(API, KEY)).statusCode).toBe(401);
  });

  it('cancels a running test search when its HTTP client disconnects', async () => {
    const started = vi.fn<(signal: AbortSignal) => void>();
    const ended = vi.fn();
    const { application } = await start({
      sources: [
        {
          id: 'sample',
          find: (_query, { signal }) =>
            new Promise((_resolve, reject) => {
              started(signal);
              signal.addEventListener(
                'abort',
                () => {
                  ended();
                  reject(new ProviderError('CANCELLED', 'Client disconnected'));
                },
                { once: true },
              );
            }),
        },
      ],
    });
    const address = await application.start();
    const client = new AbortController();
    const request = fetch(new URL(API, address), {
      method: 'POST',
      headers: { ...basic(), ...CSRF, 'content-type': 'application/json' },
      body: JSON.stringify(SEARCH),
      signal: client.signal,
    });
    const cancelled = expect(request).rejects.toMatchObject({ name: 'AbortError' });

    await vi.waitFor(
      () => {
        expect(started).toHaveBeenCalledOnce();
      },
      { interval: 10 },
    );
    client.abort();
    await cancelled;
    await vi.waitFor(
      () => {
        expect(ended).toHaveBeenCalledOnce();
      },
      { interval: 10 },
    );
    expect(started.mock.calls[0]?.[0].aborted).toBe(true);
    const status = await fetch(new URL(API, address), { headers: basic() });
    expect(await status.json()).toMatchObject({
      active: 0,
      abandoned: 0,
      errors: [{ operation: 'search', code: 'CANCELLED' }],
    });
  });

  it('preserves network cooldown and network policy through a reset request', async () => {
    const network = await startFixtureNetwork();
    try {
      network.routes.set(
        `${SAMPLE_HOST}/fixture`,
        reply(429, '<html>private upstream</html>', { 'retry-after': '60' }),
      );
      const path = '/fixture';
      let host = SAMPLE_HOST;
      const { get, post } = await start({
        network: network.overrides,
        settings: { scraper: { maxRetries: 0 } },
        sources: [
          {
            id: 'sample',
            find: async (_query, { scraper }) => {
              await scraper.fetch({ host, path });
              return { items: [] };
            },
          },
        ],
      });
      const auth = { ...basic(), ...CSRF };
      expect((await post(API, RESET, auth)).json<DiagnosticResultDto>()).toEqual({
        kind: 'reset',
        status: 'unchanged',
      });
      const limited = await post(API, SEARCH, auth);
      expect(limited.json<DiagnosticResultDto>()).toMatchObject({
        code: 'RATE_LIMITED',
        retryAfterMs: 60_000,
      });
      expect(limited.body).not.toContain('private upstream');
      expect((await post(API, RESET, auth)).json<DiagnosticResultDto>()).toEqual({
        kind: 'reset',
        status: 'protected',
      });
      expect((await post(API, SEARCH, auth)).json<DiagnosticResultDto>()).toMatchObject({
        code: 'RATE_LIMITED',
      });
      host = 'other.fixture.example';
      expect((await post(API, SEARCH, auth)).json<DiagnosticResultDto>()).toMatchObject({
        code: 'ACCESS_DENIED',
      });
      expect(network.paths(SAMPLE_HOST)).toEqual(['/fixture']);
      expect(network.received).toHaveLength(1);
      const { circuit } = (await get(API, basic())).json<DiagnosticStatusDto>();
      expect(circuit?.state).toBe('open');
      expect(circuit?.retryAfterMs).toBeGreaterThan(0);
    } finally {
      await stop();
      await network.close();
    }
  });

  it('shows where the last browser session went, and nothing that it saw', async () => {
    const network = await startFixtureNetwork();
    const secret = 'fixture-private-token';
    const magnet = 'magnet:?xt=urn:btih:';
    try {
      network.routes.set(
        `${SAMPLE_HOST}/start`,
        reply(200, `<a id="next" href="/${secret}/jump?signature=${secret}">${magnet}</a>`),
      );
      network.routes.set(
        `${SAMPLE_HOST}/${secret}/jump`,
        reply(302, '', { location: `/${secret}/end?signature=${secret}` }),
      );
      network.routes.set(
        `${SAMPLE_HOST}/${secret}/end`,
        reply(200, `<p>${magnet}${secret}</p>`, { 'set-cookie': `session=${secret}` }),
      );
      let waitForSelector = 'p';
      const { app, get, post, logs } = await start({
        network: network.overrides,
        uiDirectory: files.directory,
        settings: { scraper: { requestsPerSecond: 10, burst: 20, deadlineMs: 5000 } },
        sources: [
          {
            id: 'sample',
            capabilities: {
              transports: ['browser-session'],
              pagination: { mode: 'none' },
              searchFields: [],
            },
            ratePolicy: { requestsPerSecond: 10, burst: 20, maxConcurrency: 1 },
            find: async (_query, { scraper }) => {
              await scraper.interact?.({
                host: SAMPLE_HOST,
                path: '/start',
                query: { q: secret },
                steps: [{ click: '#next', destination: { host: SAMPLE_HOST, waitForSelector } }],
              });
              return { items: [] };
            },
          },
        ],
      });
      const auth = { ...basic(), ...CSRF };
      expect((await get(API, basic())).json<DiagnosticStatusDto>().session).toEqual([]);
      expect((await post(API, SEARCH, auth)).json()).toMatchObject({ kind: 'search' });
      const document = {
        host: SAMPLE_HOST,
        status: 200,
        durationMs: expect.any(Number) as number,
      };
      const visited = [
        { ...document, step: 0, phase: 'load' },
        { ...document, step: 1, phase: 'click', status: 302 },
        { ...document, step: 1, phase: 'click' },
      ];
      const first = await get(API, basic());
      expect(first.json<DiagnosticStatusDto>().session).toEqual(visited);

      waitForSelector = '#never';
      expect((await post(API, SEARCH, auth)).json()).toMatchObject({ code: 'TIMEOUT' });
      const { read } = await signedIn(app);
      const second = await get(UI, read);
      expect(second.json<DiagnosticStatusDto>().session).toEqual([
        ...visited,
        { ...document, step: 1, phase: 'destination', status: null },
      ]);

      expect((await get(API, KEY)).statusCode).toBe(401);
      expect((await get(UI, KEY)).statusCode).toBe(401);
      for (const text of [first.body, second.body, logs.text()]) {
        for (const hidden of [secret, magnet, 'signature', '/start']) {
          expect(text).not.toContain(hidden);
        }
      }
    } finally {
      await stop();
      await network.close();
    }
  });
});
