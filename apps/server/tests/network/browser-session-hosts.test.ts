import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  CDN,
  reply,
  SITE,
  startFixtureNetwork,
  type FixtureNetwork,
} from '../support/fixture-network.js';
import { startRuntime } from '../support/runtime.js';

const HOP = 'hop.fixture.example';
const capabilities = {
  transports: ['http', 'browser-session'] as const,
  pagination: { mode: 'none' as const },
  searchFields: [],
};
let network: FixtureNetwork;
let under: ReturnType<typeof startRuntime>;

beforeAll(async () => {
  network = await startFixtureNetwork([HOP]);
});
beforeEach(() => {
  under = startRuntime(network);
});
afterEach(async () => {
  await under.runtime.close(0);
  network.reset();
});
afterAll(() => network.close());

function scraper(sessionHosts?: readonly string[]) {
  return under.scraper('scoped', {
    capabilities,
    allowedHosts: [SITE, CDN],
    ...(sessionHosts === undefined ? {} : { sessionHosts }),
  });
}

it('follows a native HTTP redirect through a declared session-only host', async () => {
  network.routes.set(`${SITE}/`, reply(200, `<a id="start" href="https://${HOP}/jump">Open</a>`));
  network.routes.set(`${HOP}/jump`, reply(302, '', { location: `https://${CDN}/offer` }));
  network.routes.set(`${CDN}/offer`, reply(200, '<p id="offer">Offer</p>'));
  const result = await scraper([HOP]).interact?.({
    host: SITE,
    path: '/',
    steps: [
      {
        click: '#start',
        destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#offer' },
      },
    ],
  });
  expect(result?.html).toContain('id="offer"');
  expect(network.paths(HOP)).toEqual(['/jump']);
});

it('refuses the same hop host when it is not declared as a session host', async () => {
  network.routes.set(`${SITE}/`, reply(200, `<a id="start" href="https://${HOP}/jump">Open</a>`));
  network.routes.set(`${HOP}/jump`, reply(302, '', { location: `https://${CDN}/offer` }));
  network.routes.set(`${CDN}/offer`, reply(200, '<p id="offer">Offer</p>'));
  await expect(
    scraper().interact?.({
      host: SITE,
      path: '/',
      steps: [
        {
          click: '#start',
          destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#offer' },
        },
      ],
    }),
  ).rejects.toBeDefined();
  expect(network.paths(HOP)).toEqual([]);
});

it('cannot fetch or render a session-only host outside an interactive session', async () => {
  const request = { host: HOP, path: '/jump' };
  await expect(scraper([HOP]).fetch(request)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
});
