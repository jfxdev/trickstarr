import type { InteractiveRequest } from '@trickstarr/sdk';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  CDN,
  OTHER,
  reply,
  SITE,
  startFixtureNetwork,
  type FixtureNetwork,
} from '../support/fixture-network.js';
import { startRuntime } from '../support/runtime.js';

const capabilities = {
  transports: ['browser-session'] as const,
  pagination: { mode: 'none' as const },
  searchFields: [],
};
let network: FixtureNetwork;
let under: ReturnType<typeof startRuntime>;

beforeAll(async () => {
  network = await startFixtureNetwork();
});
beforeEach(() => {
  under = startRuntime(network);
});
afterEach(async () => {
  await under.runtime.close(0);
  network.reset();
});
afterAll(() => network.close());

function interact(request: InteractiveRequest, timeoutMs = 8000) {
  const scraper = under.scraper(
    'navigation',
    { capabilities, allowedHosts: [SITE, CDN] },
    undefined,
    timeoutMs,
  );
  const call = scraper.interact?.bind(scraper);
  if (call === undefined) throw new Error('Browser session transport is missing');
  return call(request);
}

it(
  'assembles a session navigation from the current pathname and JSON responses, keeping cookies',
  { timeout: 20_000 },
  async () => {
    network.routes.set(
      `${SITE}/offer-slug`,
      reply(200, '<main>entry</main>', {
        'set-cookie': 'fixture-session=1; Secure; HttpOnly; SameSite=Lax',
      }),
    );
    network.routes.set(`${SITE}/api/config`, (request, response) => {
      expect(request.url).toBe('/api/config?p=offer-slug');
      expect(request.headers.cookie).toBe('fixture-session=1');
      reply(200, '{"code":"access-code"}', { 'content-type': 'application/json' })(
        request,
        response,
      );
    });
    network.routes.set(`${CDN}/api/end`, (request, response) => {
      expect(request.url).toBe('/api/end?code=access-code');
      expect(request.headers.cookie).toBeUndefined();
      reply(200, JSON.stringify({ url: `https://${CDN}/hop/access-code`, code: 'access-code' }), {
        'content-type': 'application/json',
      })(request, response);
    });
    network.routes.set(`${CDN}/hop/access-code`, (request, response) => {
      expect(request.headers.cookie).toBeUndefined();
      reply(200, `<main><a id="leave" href="https://${SITE}/done">Done</a></main>`)(
        request,
        response,
      );
    });
    network.routes.set(`${SITE}/done`, (request, response) => {
      expect(request.headers.cookie).toBe('fixture-session=1');
      reply(200, '<p id="complete">done</p>')(request, response);
    });
    const result = await interact({
      host: SITE,
      path: '/offer-slug',
      steps: [
        {
          navigate: { host: SITE, path: '/api/config', query: { p: { fromUrl: 'pathname' } } },
          destination: { host: SITE, pathPrefix: '/api/config' },
        },
        {
          navigate: { host: CDN, path: '/api/end', query: { code: { fromJson: 'code' } } },
          destination: { host: CDN, pathPrefix: '/api/end' },
        },
        { navigate: { fromJson: 'url' }, destination: { host: CDN, pathPrefix: '/hop' } },
        {
          click: '#leave',
          destination: { host: SITE, pathPrefix: '/done', waitForSelector: '#complete' },
        },
      ],
    });
    expect(result.status).toBe(200);
    expect(result.html).toContain('done');
    expect(network.received.map(({ url }) => url.split('?')[0])).toEqual([
      '/offer-slug',
      '/api/config',
      '/api/end',
      '/hop/access-code',
      '/done',
    ]);
  },
);

it('validates navigation targets before and during the session', async () => {
  const base = {
    host: SITE,
    path: '/',
    steps: [{ navigate: { host: OTHER, path: '/api/end' }, destination: { host: OTHER } }] as const,
  };
  await expect(interact(base)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(
    interact({
      ...base,
      steps: [
        {
          navigate: { host: CDN, path: '/api/end' },
          popup: true,
          destination: { host: CDN, pathPrefix: '/api/end' },
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.received).toEqual([]);

  network.routes.set(`${SITE}/`, reply(200, '<main>entry</main>'));
  network.routes.set(
    `${SITE}/api/config`,
    reply(200, JSON.stringify({ url: `https://${OTHER}/hop` }), {
      'content-type': 'application/json',
    }),
  );
  await expect(
    interact({
      host: SITE,
      path: '/',
      steps: [
        {
          navigate: { host: SITE, path: '/api/config' },
          destination: { host: SITE, pathPrefix: '/api/config' },
        },
        { navigate: { fromJson: 'url' }, destination: { host: CDN, pathPrefix: '/hop' } },
      ],
    }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(SITE)).toEqual(['/', '/api/config']);
  expect(network.paths(CDN)).toEqual([]);
  expect(network.paths(OTHER)).toEqual([]);
});

it.each([
  ['a non-string field', '{"code":42}', 'application/json'],
  ['a missing field', '{}', 'application/json'],
  ['an empty field', '{"code":""}', 'application/json'],
  ['an oversized field', JSON.stringify({ code: 'a'.repeat(401) }), 'application/json'],
  ['a JSON array document', '["code"]', 'application/json'],
  ['malformed JSON', '{broken', 'application/json'],
  ['a non-JSON content type', '{"code":"access-code"}', 'text/plain'],
])(
  'stops with PARSE_FAILED on %s without navigating to the derived target',
  async (_label, body, type) => {
    network.routes.set(`${SITE}/offer-slug`, reply(200, '<main>entry</main>'));
    network.routes.set(`${SITE}/api/config`, reply(200, body, { 'content-type': type }));

    await expect(
      interact({
        host: SITE,
        path: '/offer-slug',
        steps: [
          {
            navigate: { host: SITE, path: '/api/config', query: { p: { fromUrl: 'pathname' } } },
            destination: { host: SITE, pathPrefix: '/api/config' },
          },
          {
            navigate: {
              host: CDN,
              path: '/api/end',
              query: { code: { fromJson: 'code' } },
            },
            destination: { host: CDN, pathPrefix: '/api/end' },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PARSE_FAILED' });
    expect(network.paths(CDN)).toEqual([]);
  },
);

it('navigates to the fixed endpoint with a valid JSON field used as a query value', async () => {
  network.routes.set(`${SITE}/offer-slug`, reply(200, '<main>entry</main>'));
  network.routes.set(
    `${SITE}/api/config`,
    reply(200, '{"code":"access-code"}', {
      'content-type': 'application/json',
    }),
  );
  network.routes.set(
    `${CDN}/api/end`,
    reply(200, '{"ok":true}', { 'content-type': 'application/json' }),
  );

  const result = await interact({
    host: SITE,
    path: '/offer-slug',
    steps: [
      {
        navigate: { host: SITE, path: '/api/config', query: { p: { fromUrl: 'pathname' } } },
        destination: { host: SITE, pathPrefix: '/api/config' },
      },
      {
        navigate: { host: CDN, path: '/api/end', query: { code: { fromJson: 'code' } } },
        destination: { host: CDN, pathPrefix: '/api/end' },
      },
    ],
  });
  expect(result.status).toBe(200);
  expect(network.paths(CDN)).toEqual(['/api/end?code=access-code']);
});

it('forgets remembered JSON after a navigation that is not JSON', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<main>entry</main>'));
  network.routes.set(
    `${SITE}/config`,
    reply(200, '{"code":"first"}', { 'content-type': 'application/json' }),
  );
  network.routes.set(`${SITE}/next`, reply(200, '<main>next page</main>'));

  await expect(
    interact({
      host: SITE,
      path: '/',
      steps: [
        {
          navigate: { host: SITE, path: '/config' },
          destination: { host: SITE, pathPrefix: '/config' },
        },
        {
          navigate: { host: SITE, path: '/next' },
          destination: { host: SITE, pathPrefix: '/next' },
        },
        {
          navigate: { host: CDN, path: '/api/end', query: { code: { fromJson: 'code' } } },
          destination: { host: CDN, pathPrefix: '/api/end' },
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'PARSE_FAILED' });
  expect(network.paths(CDN)).toEqual([]);
});

it('refuses a denied JSON endpoint before using its body', async () => {
  network.routes.set(`${SITE}/offer-slug`, reply(200, '<main>entry</main>'));
  network.routes.set(
    `${SITE}/api/config`,
    reply(403, 'Forbidden', { 'content-type': 'application/json' }),
  );

  await expect(
    interact({
      host: SITE,
      path: '/offer-slug',
      steps: [
        {
          navigate: { host: SITE, path: '/api/config' },
          destination: { host: SITE, pathPrefix: '/api/config' },
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});
