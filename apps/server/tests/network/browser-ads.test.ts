import type { AdHost } from '@trickstarr/sdk';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  CDN,
  reply,
  SITE,
  startFixtureNetwork,
  type FixtureNetwork,
} from '../support/fixture-network.js';
import { startRuntime } from '../support/runtime.js';

const AD = 'creatives.adnet.example';
const SUFFIX = 'adnet.example';
const adHosts = [{ pageHost: CDN, suffix: SUFFIX }];
const capabilities = {
  transports: ['http', 'browser-session'] as const,
  pagination: { mode: 'none' as const },
  searchFields: [],
};
let network: FixtureNetwork;
let under: ReturnType<typeof startRuntime>;

beforeAll(async () => {
  network = await startFixtureNetwork([AD]);
});
beforeEach(() => {
  under = startRuntime(network);
  network.routes.set(`${SITE}/`, reply(200, `<a id="start" href="https://${CDN}/offer">Open</a>`));
  network.routes.set(
    `${AD}/px`,
    reply(200, 'ok', { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }),
  );
});
afterEach(async () => {
  await under.runtime.close(0);
  network.reset();
});
afterAll(() => network.close());

const offer = reply(
  200,
  `<body><script>
     fetch('https://${AD}/px')
       .then((r) => r.text())
       .then(() => document.body.append(Object.assign(document.createElement('b'), { id: 'adok', textContent: 'ad ok' })))
       .catch(() => document.body.append(Object.assign(document.createElement('b'), { id: 'adfail', textContent: 'ad blocked' })));
   </script></body>`,
);

function scraper(withAds: boolean, declared: readonly AdHost[] = adHosts) {
  return under.scraper('scoped', {
    capabilities,
    allowedHosts: [SITE, CDN],
    ...(withAds ? { adHosts: [...declared] } : {}),
  });
}

it('loads a declared ad-host subresource under its session page, without cookies', async () => {
  network.routes.set(`${CDN}/offer`, offer);
  const result = await scraper(true).interact?.({
    host: SITE,
    path: '/',
    steps: [
      {
        click: '#start',
        destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#adok' },
      },
    ],
  });
  expect(result?.html).toContain('id="adok"');
  expect(network.paths(AD)).toEqual(['/px']);
  const requests = network.received.filter(({ host }) => host === AD);
  expect(requests[0]?.headers).not.toHaveProperty('cookie');
  expect(requests[0]?.headers).not.toHaveProperty('referer');
});

it('refuses the same ad-host subresource when no ad hosts are declared', async () => {
  network.routes.set(`${CDN}/offer`, offer);
  const result = await scraper(false).interact?.({
    host: SITE,
    path: '/',
    steps: [
      {
        click: '#start',
        destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#adfail' },
      },
    ],
  });
  expect(result?.html).toContain('id="adfail"');
  expect(network.paths(AD)).toEqual([]);
});

it.each([
  ['that host', AD, '#adok'],
  ['a parent of it', SUFFIX, '#adfail'],
])('loads from an ad host that is declared exactly only if it is %s', async (_name, host, seen) => {
  network.routes.set(`${CDN}/offer`, offer);
  const result = await scraper(true, [{ pageHost: CDN, host }]).interact?.({
    host: SITE,
    path: '/',
    steps: [
      { click: '#start', destination: { host: CDN, pathPrefix: '/offer', waitForSelector: seen } },
    ],
  });
  expect(result?.html).toContain(`id="${seen.slice(1)}"`);
  expect(network.paths(AD)).toEqual(host === AD ? ['/px'] : []);
});

it('drops ad Set-Cookie headers, ignores ad refusals for source cooldown, and refuses top-level ad navigation', async () => {
  network.routes.set(
    `${AD}/px`,
    reply(403, 'denied by ad host', {
      'content-type': 'text/plain',
      'set-cookie': 'ad-tracker=1; Path=/',
    }),
  );
  network.routes.set(
    `${CDN}/offer`,
    reply(
      200,
      `<body><iframe src="https://${AD}/px"></iframe><img src="https://${AD}/px" onerror="document.body.append(Object.assign(document.createElement('b'),{id:'adfail',textContent:'failed'}))"><a id="top" href="https://${AD}/px">Ad</a></body>`,
    ),
  );
  const result = await scraper(true).interact?.({
    host: SITE,
    path: '/',
    steps: [
      {
        click: '#start',
        destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#adfail' },
      },
    ],
  });
  expect(result?.html).toContain('id="adfail"');
  expect(network.received.filter(({ host }) => host === AD)).toHaveLength(1);
  expect(network.received.find(({ host }) => host === AD)?.headers['sec-fetch-dest']).not.toBe(
    'iframe',
  );

  network.routes.set(`${SITE}/`, reply(200, `<a id="top" href="https://${AD}/px">Ad</a>`));
  await expect(
    scraper(true).interact?.({
      host: SITE,
      path: '/',
      steps: [{ click: '#top', destination: { host: CDN } }],
    }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it('admits each of two identical approved ad subresource requests', async () => {
  network.routes.set(`${AD}/px`, (request, response) => {
    setTimeout(() => {
      reply(200, 'ok', {
        'content-type': 'text/plain',
        'access-control-allow-origin': '*',
      })(request, response);
    }, 150);
  });
  network.routes.set(
    `${CDN}/offer`,
    reply(
      200,
      `<body><script>
        const url = 'https://${AD}/px';
        Promise.all([fetch(url, { cache: 'no-store' }), fetch(url, { cache: 'no-store' })])
          .then((answers) => Promise.all(answers.map((r) => r.text())))
          .then(() => document.body.append(Object.assign(document.createElement('b'), { id: 'two', textContent: 'two' })))
          .catch(() => document.body.append(Object.assign(document.createElement('b'), { id: 'failed', textContent: 'failed' })));
      </script></body>`,
    ),
  );
  const result = await scraper(true).interact?.({
    host: SITE,
    path: '/',
    steps: [
      {
        click: '#start',
        destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#two' },
      },
    ],
  });
  expect(result?.html).toContain('id="two"');
  expect(network.paths(AD)).toEqual(['/px', '/px']);
});

// Loads as many ads as it can, and more whenever one fails.
const flood = (count: number, body = '') =>
  reply(
    200,
    `<body>${body}<script>
      for (let i = 0; i < ${String(count)}; i += 1) fetch('https://${AD}/px?i=' + i).catch(() => {});
    </script></body>`,
  );

it('reaches the next documents while ads use up their share', async () => {
  await under.runtime.close(0);
  under = startRuntime(network, { renderMaxRequests: 20, requestsPerSecond: 10, burst: 10 });
  network.routes.set(
    `${CDN}/offer`,
    flood(100, `<a id="next" href="https://${SITE}/done">Next</a>`),
  );
  network.routes.set(`${SITE}/done`, reply(200, '<p id="done">done</p>'));
  const result = await scraper(true).interact?.({
    host: SITE,
    path: '/',
    steps: [
      { click: '#start', destination: { host: CDN, pathPrefix: '/offer' } },
      { click: '#next', destination: { host: SITE, waitForSelector: '#done' } },
    ],
  });
  expect(result?.html).toContain('id="done"');
  expect(network.paths(AD).length).toBeGreaterThan(0);
  expect(network.paths(AD).length).toBeLessThanOrEqual(8);
  expect(network.paths(SITE)).toEqual(['/', '/done']);
});

it('leaves nothing behind when it is cancelled while ads wait', async () => {
  await under.runtime.close(0);
  under = startRuntime(network, { requestsPerSecond: 1, burst: 1 });
  network.routes.set(`${CDN}/offer`, flood(30));
  const gate = new AbortController();
  const pending = under
    .scraper('scoped', { capabilities, allowedHosts: [SITE, CDN], adHosts }, gate.signal)
    .interact?.({
      host: SITE,
      path: '/',
      steps: [
        {
          click: '#start',
          destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#x' },
        },
      ],
    });
  const cancelled = expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect.poll(() => network.paths(AD).length, { timeout: 8000 }).toBe(1);
  gate.abort();
  await cancelled;
  expect(under.runtime.status('scoped')).toMatchObject({ active: 0, health: 'healthy' });
  const sent = network.received.length;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(network.received).toHaveLength(sent);
});
