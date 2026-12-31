import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  CDN,
  reply,
  SITE,
  startFixtureNetwork,
  type FixtureNetwork,
} from '../support/fixture-network.js';
import { startRuntime } from '../support/runtime.js';

const ASSETS = 'assets.fixture.example';
const SCRIPT = '/assets/approved.js';
const SOURCE = `https://${ASSETS}${SCRIPT}`;
const SCRIPT_HEADERS = { 'content-type': 'application/javascript' };
const browserScripts = [{ pageHost: CDN, host: ASSETS, path: SCRIPT }];
const capabilities = {
  transports: ['http', 'browser-session'] as const,
  pagination: { mode: 'none' as const },
  searchFields: [],
};
let network: FixtureNetwork;
let under: ReturnType<typeof startRuntime>;

beforeAll(async () => {
  network = await startFixtureNetwork([ASSETS]);
});
beforeEach(() => {
  under = startRuntime(network);
  network.routes.set(
    `${SITE}/`,
    reply(
      200,
      `<script src="${SOURCE}"></script><a id="start" href="https://${CDN}/offer">Open</a>`,
    ),
  );
});
afterEach(async () => {
  await under.runtime.close(0);
  network.reset();
});
afterAll(() => network.close());

function scraper() {
  return under.scraper('scoped', { capabilities, allowedHosts: [SITE, CDN], browserScripts });
}

it('loads only the declared script on the declared top-level page', async () => {
  network.routes.set(
    `${CDN}/offer`,
    reply(
      200,
      `
    <script src="${SOURCE}?unapproved=1"></script>
    <script src="https://${ASSETS}/assets/unapproved.js"></script>
    <iframe src="${SOURCE}"></iframe>
    <script>fetch('${SOURCE}').catch(() => undefined)</script>
    <script src="${SOURCE}" defer></script>
  `,
    ),
  );
  network.routes.set(
    `${ASSETS}${SCRIPT}`,
    reply(
      200,
      `
    const ready = document.createElement('p');
    ready.id = 'ready';
    ready.textContent = 'Script ready';
    document.body.append(ready);
  `,
      SCRIPT_HEADERS,
    ),
  );
  await expect(scraper().fetch({ host: ASSETS, path: SCRIPT })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  const result = await scraper().interact?.({
    host: SITE,
    path: '/',
    steps: [
      {
        click: '#start',
        destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#ready' },
      },
    ],
  });
  expect(result?.html).toContain('Script ready');
  const requests = network.received.filter(({ host }) => host === ASSETS);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ url: SCRIPT, method: 'GET' });
  expect(requests[0]?.headers).not.toHaveProperty('cookie');
  expect(requests[0]?.headers).not.toHaveProperty('referer');
});

it('does not follow an approved script redirect even to a declared page host', async () => {
  network.routes.set(
    `${CDN}/offer`,
    reply(
      200,
      `
    <body><script src="${SOURCE}" onerror="document.body.append(Object.assign(document.createElement('b'),{id:'declined',textContent:'declined'}))"></script></body>
  `,
    ),
  );
  network.routes.set(
    `${ASSETS}${SCRIPT}`,
    reply(302, '', { location: `https://${SITE}/unapproved.js` }),
  );
  const result = await scraper().interact?.({
    host: SITE,
    path: '/',
    steps: [
      {
        click: '#start',
        destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#declined' },
      },
    ],
  });
  expect(result?.html).toContain('id="declined"');
  expect(network.paths(ASSETS)).toEqual([SCRIPT]);
  expect(network.paths(SITE)).toEqual(['/']);
});

it('refuses a non-JavaScript script answer with an empty 502 and never allows top-level script-host navigation', async () => {
  network.routes.set(
    `${ASSETS}${SCRIPT}`,
    reply(200, '<p>not code</p>', { 'content-type': 'text/html' }),
  );
  network.routes.set(
    `${CDN}/offer`,
    reply(
      200,
      `<body><script src="${SOURCE}" onerror="document.body.append(Object.assign(document.createElement('b'),{id:'declined',textContent:'declined'}))"></script><a id="escape" href="${SOURCE}">Escape</a></body>`,
    ),
  );
  const result = await scraper().interact?.({
    host: SITE,
    path: '/',
    steps: [
      {
        click: '#start',
        destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#declined' },
      },
    ],
  });
  expect(result?.html).toContain('id="declined"');

  network.routes.set(`${CDN}/offer`, reply(200, `<a id="escape" href="${SOURCE}">Escape</a>`));
  await expect(
    scraper().interact?.({
      host: SITE,
      path: '/',
      steps: [{ click: '#start', destination: { host: CDN, pathPrefix: '/offer' } }],
    }),
  ).resolves.toBeDefined();

  network.routes.set(`${SITE}/`, reply(200, `<a id="top" href="${SOURCE}">Top</a>`));
  await expect(
    scraper().interact?.({
      host: SITE,
      path: '/',
      steps: [{ click: '#top', destination: { host: CDN } }],
    }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});

it('keeps browser script hosts unreachable from fetch and render', async () => {
  await expect(scraper().fetch({ host: ASSETS, path: SCRIPT })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  await expect(scraper().render({ host: ASSETS, path: SCRIPT })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(network.paths(ASSETS)).toEqual([]);
});

it('counts upstream headers of a rejected script against the shared byte budget', async () => {
  const limited = startRuntime(network, { renderMaxBytes: 4096 });
  try {
    network.routes.set(
      `${ASSETS}${SCRIPT}`,
      reply(200, 'no', {
        'content-type': 'text/html',
        'x-padding': 'x'.repeat(6000),
      }),
    );
    network.routes.set(
      `${CDN}/offer`,
      reply(
        200,
        `<body><script src="${SOURCE}" onerror="document.body.append(Object.assign(document.createElement('b'),{id:'declined',textContent:'declined'}))"></script></body>`,
      ),
    );
    await expect(
      limited
        .scraper('scoped', { capabilities, allowedHosts: [SITE, CDN], browserScripts })
        .interact?.({
          host: SITE,
          path: '/',
          steps: [
            {
              click: '#start',
              destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#declined' },
            },
          ],
        }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  } finally {
    await limited.runtime.close(0);
  }
});
