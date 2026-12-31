import {
  createFakeCache,
  createFakeClock,
  createFakeContext,
  createFakeLogger,
  createFixtureScraper,
  validateConfig,
} from '@trickstarr/provider-testing';
import { type BrowserStep, ProviderError } from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { SAMPLE_HOST, sampleManifest } from '../../../tests/support/sample-provider.js';

const manifest = sampleManifest();
const request = { host: SAMPLE_HOST, path: '/a' };

describe('fakes', () => {
  it('expires cache entries against the fake clock', async () => {
    const clock = createFakeClock(0);
    const cache = createFakeCache(clock);
    await cache.set('a', 1, 10);
    await expect(cache.get('a')).resolves.toBe(1);
    clock.advance(10_000);
    await expect(cache.get('a')).resolves.toBeUndefined();
    await cache.set('b', 2, 10);
    await cache.delete('b');
    await expect(cache.get('b')).resolves.toBeUndefined();
  });

  it('records log entries', () => {
    const logger = createFakeLogger();
    logger.debug('d');
    logger.info('i', { a: 1 });
    logger.warn('w');
    logger.error('e');
    expect(logger.entries.map((entry) => entry.level)).toEqual(['debug', 'info', 'warn', 'error']);
  });
});

describe('fixture scraper', () => {
  it('serves matching routes over both transports', async () => {
    const scraper = createFixtureScraper({
      manifest: {
        ...manifest,
        capabilities: { ...manifest.capabilities, transports: ['http', 'browser'] },
      },
      routes: [
        { path: '/a', query: { q: '1' }, body: 'one' },
        { path: '/a', body: new Uint8Array([50]), status: 201, headers: { x: 'y' } },
        { path: '/a', transport: 'browser', body: '<html></html>' },
        { path: '/bytes', transport: 'browser', body: new Uint8Array([51]) },
        { path: '/empty' },
        { path: '/empty', transport: 'browser' },
      ],
    });

    const first = await scraper.fetch({ ...request, query: { q: '1' } });
    expect(new TextDecoder().decode(first.body)).toBe('one');
    await expect(scraper.fetch(request)).resolves.toMatchObject({
      status: 201,
      headers: { x: 'y' },
    });
    await expect(scraper.render(request)).resolves.toEqual({ status: 200, html: '<html></html>' });
    await expect(scraper.render({ ...request, path: '/bytes' })).resolves.toMatchObject({
      html: '3',
    });
    await expect(scraper.fetch({ ...request, path: '/empty' })).resolves.toMatchObject({
      status: 200,
    });
    await expect(scraper.render({ ...request, path: '/empty' })).resolves.toMatchObject({
      html: '',
    });
    expect(scraper.requests).toHaveLength(6);
  });

  it('enforces hosts, transports and paths', async () => {
    const scraper = createFixtureScraper({ manifest });
    await expect(scraper.fetch({ ...request, host: 'evil.example' })).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(scraper.fetch({ ...request, path: '//evil.example' })).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(scraper.render(request)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(scraper.requests).toHaveLength(0);
  });

  it('fails loudly without a fixture and replays scripted errors', async () => {
    const scraper = createFixtureScraper({
      manifest,
      routes: [{ path: '/limited', error: new ProviderError('RATE_LIMITED', 'x') }],
    });
    await expect(scraper.fetch(request)).rejects.toThrow('No fixture for http');
    await expect(scraper.fetch({ ...request, path: '/limited' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
  });

  it('cancels pending requests', async () => {
    const controller = new AbortController();
    const scraper = createFixtureScraper({ manifest, hang: true, signal: controller.signal });
    const pending = scraper.fetch(request);
    await scraper.firstRequest;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('configuration', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: { size: { type: 'integer', minimum: 1, default: 5 } },
  };

  it('applies defaults without mutating the input', () => {
    const input = {};
    expect(validateConfig(schema, input)).toEqual({ ok: true, value: { size: 5 } });
    expect(input).toEqual({});
  });

  it.each([{ size: 0 }, { other: 1 }, { size: () => 1 }])('rejects %j', (config) => {
    expect(validateConfig(schema, config).ok).toBe(false);
  });

  it('reports a schema that cannot be compiled', () => {
    expect(validateConfig({ type: 'object', requried: ['a'] }, {})).toMatchObject({ ok: false });
  });

  it('refuses a context with invalid configuration', () => {
    expect(() => createFakeContext({ manifest, config: { unexpected: true } })).toThrow(
      'Invalid test configuration',
    );
  });
});

describe('fixture scraper methods and statuses', () => {
  const posting = {
    ...manifest,
    capabilities: { ...manifest.capabilities, httpMethods: ['GET', 'POST'] as const },
  };

  it('matches routes on the method and the body', async () => {
    const body = { type: 'form', fields: { q: 'reel' } } as const;
    const scraper = createFixtureScraper({
      manifest: posting,
      routes: [
        { path: '/a', method: 'POST', requestBody: body, body: 'form' },
        { path: '/a', method: 'POST', body: 'other' },
        { path: '/a', body: 'get' },
      ],
    });
    const read = async (extra: object) =>
      new TextDecoder().decode((await scraper.fetch({ ...request, ...extra })).body);

    await expect(read({ method: 'POST', body })).resolves.toBe('form');
    await expect(read({ method: 'POST' })).resolves.toBe('other');
    await expect(read({})).resolves.toBe('get');
    expect(scraper.requests[0]).toMatchObject({ method: 'POST', body, transport: 'http' });
  });

  it('refuses a method the manifest does not declare', async () => {
    const scraper = createFixtureScraper({ manifest });
    await expect(scraper.fetch({ ...request, method: 'POST' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
    expect(scraper.requests).toHaveLength(0);
  });

  it.each([
    [401, 'ACCESS_DENIED'],
    [403, 'ACCESS_DENIED'],
    [429, 'RATE_LIMITED'],
    [451, 'ACCESS_DENIED'],
    [500, 'UNAVAILABLE'],
    [503, 'UNAVAILABLE'],
  ])('rejects a %i as the runtime does', async (status, code) => {
    const scraper = createFixtureScraper({ manifest, routes: [{ path: '/a', status }] });
    await expect(scraper.fetch(request)).rejects.toMatchObject({ code });
  });

  it.each([
    [{ status: 403, headers: { 'cf-mitigated': 'challenge' } }, 'CHALLENGE_REQUIRED'],
    [{ status: 429, body: '<div class="g-recaptcha">' }, 'CHALLENGE_REQUIRED'],
    [{ status: 200, body: '<title>Just a moment...</title>cf_chl_opt' }, 'CHALLENGE_REQUIRED'],
  ])('reports a challenge before anything else: %o', async (response, code) => {
    const scraper = createFixtureScraper({ manifest, routes: [{ path: '/a', ...response }] });
    await expect(scraper.fetch(request)).rejects.toMatchObject({ code });
  });

  it.each([
    ['60', 60_000],
    ['Thu, 01 Jan 1970 00:01:30 GMT', 90_000],
  ])('keeps the wait of Retry-After %s', async (value, retryAfterMs) => {
    const scraper = createFixtureScraper({
      manifest,
      clock: createFakeClock(0),
      routes: [{ path: '/a', status: 429, headers: { 'retry-after': value } }],
    });
    await expect(scraper.fetch(request)).rejects.toMatchObject({ retry: { retryAfterMs } });
  });
});

describe('fixture scraper interactive sessions', () => {
  const sessionManifest = {
    ...manifest,
    capabilities: { ...manifest.capabilities, transports: ['browser-session'] as const },
  };
  const sessionRequest = {
    ...request,
    steps: [{ click: '#next', destination: { host: SAMPLE_HOST, pathPrefix: '/next' } }],
  };

  it('serves browser-session routes and records steps', async () => {
    const scraper = createFixtureScraper({
      manifest: sessionManifest,
      routes: [
        { path: '/a', transport: 'browser-session', body: '<p id="done">ok</p>' },
        { path: '/bytes', transport: 'browser-session', body: new Uint8Array([52]) },
        { path: '/empty', transport: 'browser-session' },
      ],
    });
    await expect(scraper.interact?.(sessionRequest)).resolves.toEqual({
      status: 200,
      html: '<p id="done">ok</p>',
    });
    await expect(scraper.interact?.({ ...sessionRequest, path: '/bytes' })).resolves.toMatchObject({
      html: '4',
    });
    await expect(scraper.interact?.({ ...sessionRequest, path: '/empty' })).resolves.toEqual({
      status: 200,
      html: '',
    });
    expect(scraper.requests[0]).toMatchObject({
      transport: 'browser-session',
      path: '/a',
      steps: sessionRequest.steps,
    });
  });

  it('enforces capability, hosts, and schemas on interact', async () => {
    const noCap = createFixtureScraper({ manifest });
    await expect(noCap.interact?.(sessionRequest)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
    // As in the server, the transport is judged before the destinations.
    await expect(
      noCap.interact?.({
        ...sessionRequest,
        steps: [{ click: '#next', destination: { host: 'evil.example' } }],
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    const withCap = createFixtureScraper({
      manifest: sessionManifest,
      routes: [{ path: '/start', transport: 'browser-session', body: '<p>ok</p>' }],
    });
    await expect(
      withCap.interact?.({
        ...sessionRequest,
        steps: [{ click: '#next', destination: { host: 'evil.example' } }],
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(
      withCap.interact?.({
        ...sessionRequest,
        steps: [{ click: '#next >> text=x', destination: { host: SAMPLE_HOST } }],
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(noCap.requests).toHaveLength(0);
    expect(withCap.requests).toHaveLength(0);
  });

  it('rejects refusals, challenges, cancellation and elapsed deadlines on interact', async () => {
    const challenged = createFixtureScraper({
      manifest: sessionManifest,
      clock: createFakeClock(0),
      routes: [
        {
          path: '/a',
          transport: 'browser-session',
          status: 429,
          headers: { 'retry-after': '45' },
        },
      ],
    });
    await expect(challenged.interact?.(sessionRequest)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retry: { retryAfterMs: 45_000 },
    });

    const controller = new AbortController();
    const hanging = createFixtureScraper({
      manifest: sessionManifest,
      hang: true,
      signal: controller.signal,
    });
    const pending = hanging.interact?.(sessionRequest);
    await hanging.firstRequest;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });

    const expired = createFixtureScraper({
      manifest: sessionManifest,
      clock: createFakeClock(1000),
      deadline: 1000,
    });
    await expect(expired.interact?.(sessionRequest)).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('fixture scraper scoped session extensions', () => {
  const sessionManifest = {
    ...manifest,
    allowedHosts: [SAMPLE_HOST, 'cdn.files.example'],
    capabilities: { ...manifest.capabilities, transports: ['browser-session'] as const },
    redirectHops: [
      { source: SAMPLE_HOST, via: 'jump.files.example', destination: 'cdn.files.example' },
      {
        source: SAMPLE_HOST,
        via: SAMPLE_HOST,
        destination: 'cdn.files.example',
        pathPrefix: '/go',
      },
    ],
  };
  const base = {
    host: SAMPLE_HOST,
    path: '/start',
    steps: [
      {
        navigate: {
          host: 'cdn.files.example',
          path: '/api/end',
          query: { code: { fromJson: 'code' } },
        },
        destination: { host: 'cdn.files.example', pathPrefix: '/api/end' },
      },
    ],
  };

  it('accepts navigate steps only on declared hosts', async () => {
    const scraper = createFixtureScraper({
      manifest: sessionManifest,
      routes: [{ path: '/start', transport: 'browser-session', body: '<p>ok</p>' }],
    });
    await expect(scraper.interact?.(base)).resolves.toMatchObject({ status: 200 });
    expect(scraper.requests[0]).toMatchObject({ transport: 'browser-session', steps: base.steps });

    await expect(
      scraper.interact?.({
        ...base,
        steps: [
          {
            navigate: { host: 'evil.files.example', path: '/api/end' },
            destination: { host: 'cdn.files.example' },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(scraper.requests).toHaveLength(1);
  });

  it('checks via and via.redirect against declared hosts and redirectHops rules', async () => {
    const scraper = createFixtureScraper({
      manifest: sessionManifest,
      routes: [{ path: '/start', transport: 'browser-session', body: '<p>ok</p>' }],
    });
    const withVia = (via: BrowserStep['via']) => ({
      host: SAMPLE_HOST,
      path: '/start',
      steps: [
        {
          click: '#start',
          destination: { host: 'cdn.files.example', pathPrefix: '/offer' },
          via,
        },
      ],
    });

    await expect(
      scraper.interact?.(withVia({ on: { host: SAMPLE_HOST, pathPrefix: '/jump' }, click: '#go' })),
    ).resolves.toBeDefined();
    await expect(
      scraper.interact?.(
        withVia({
          on: { host: SAMPLE_HOST, pathPrefix: '/jump' },
          click: '#go',
          redirect: { host: 'jump.files.example', anchor: 'a' },
        }),
      ),
    ).resolves.toBeDefined();
    await expect(
      scraper.interact?.(
        withVia({
          on: { host: SAMPLE_HOST, pathPrefix: '/checkpoint' },
          click: '#go',
          redirect: { host: SAMPLE_HOST, anchor: 'a', pathPrefix: '/go' },
        }),
      ),
    ).resolves.toBeDefined();

    for (const bad of [
      { on: { host: 'evil.files.example' }, click: '#go' },
      {
        on: { host: SAMPLE_HOST },
        click: '#go',
        redirect: { host: 'jump.files.example', anchor: 'a' },
      },
      {
        on: { host: SAMPLE_HOST, pathPrefix: '/checkpoint' },
        click: '#go',
        redirect: { host: SAMPLE_HOST, anchor: 'a', pathPrefix: '/other' },
      },
      {
        on: { host: SAMPLE_HOST, pathPrefix: '/checkpoint' },
        click: '#go',
        redirect: { host: 'unapproved.files.example', anchor: 'a' },
      },
    ]) {
      await expect(scraper.interact?.(withVia(bad))).rejects.toMatchObject({
        code: 'ACCESS_DENIED',
      });
    }
    expect(scraper.requests).toHaveLength(3);
  });
});

describe('results of a fixture session', () => {
  const scraper = createFixtureScraper({
    manifest: {
      allowedHosts: ['site.example'],
      capabilities: {
        transports: ['browser-session'],
        httpMethods: ['GET'],
        pagination: { mode: 'none' },
        searchFields: [],
      },
    },
    routes: [
      {
        ...{ path: '/', transport: 'browser-session', body: '{"a":1}' },
        headers: { 'Content-Type': 'application/json' },
      },
    ],
  });
  const ask = (result?: { type: 'json' | 'text' }) =>
    scraper.interact?.({
      ...{ host: 'site.example', path: '/' },
      steps: [{ click: '#a', destination: { host: 'site.example' } }],
      ...(result === undefined ? {} : { result }),
    });

  it('are data only if asked for, and only of the right type', async () => {
    await expect(ask()).resolves.toEqual({ status: 200, html: '{"a":1}' });
    await expect(ask({ type: 'json' })).resolves.toEqual({
      ...{ status: 200, html: '' },
      content: { type: 'json', value: { a: 1 } },
    });
    await expect(ask({ type: 'text' })).rejects.toMatchObject({ code: 'PARSE_FAILED' });
  });
});
