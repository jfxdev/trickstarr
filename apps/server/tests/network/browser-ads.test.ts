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

function scraper(withAds: boolean) {
  return under.scraper('scoped', {
    capabilities,
    allowedHosts: [SITE, CDN],
    ...(withAds ? { adHosts } : {}),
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
