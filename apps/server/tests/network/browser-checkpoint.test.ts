import type { BrowserStep } from '@trickstarr/sdk';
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

function interact(steps: readonly BrowserStep[], timeoutMs = 7000) {
  const scraper = under.scraper(
    'checkpoint',
    { capabilities, allowedHosts: [SITE, CDN] },
    undefined,
    timeoutMs,
  );
  const call = scraper.interact?.bind(scraper);
  if (call === undefined) throw new Error('Browser session transport is missing');
  return call({ host: SITE, path: '/', steps: [...steps] });
}

it('follows one published link on a declared intermediate document and lands on the destination', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="start" href="/step/one">Start</a>'));
  network.routes.set(
    `${SITE}/step/one`,
    reply(200, `<main><a id="next" href="https://${CDN}/offer">Next</a></main>`),
  );
  network.routes.set(`${CDN}/offer`, reply(200, '<p id="offer">Offer</p>'));

  const result = await interact([
    {
      click: '#start',
      destination: { host: CDN, pathPrefix: '/offer', waitForSelector: '#offer' },
      via: { on: { host: SITE, pathPrefix: '/step' }, click: '#next' },
    },
  ]);
  expect(result.status).toBe(200);
  expect(result.html).toContain('id="offer"');
  expect(network.paths(SITE)).toEqual(['/', '/step/one']);
  expect(network.paths(CDN)).toEqual(['/offer']);
});

it('skips the intermediate link when the document reaches the final destination by itself', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="start" href="/step/one">Start</a>'));
  network.routes.set(
    `${SITE}/step/one`,
    reply(
      200,
      `<main></main>
       <script>
         setTimeout(() => {
           const a = document.createElement('a');
           a.id = 'next';
           a.href = 'https://${CDN}/offer';
           a.textContent = 'Next';
           document.querySelector('main').append(a);
         }, 5000);
         setTimeout(() => { location.href = 'https://${CDN}/offer'; }, 250);
       </script>`,
    ),
  );
  network.routes.set(`${CDN}/offer`, reply(200, '<p>Offer</p>'));

  const result = await interact([
    {
      click: '#start',
      destination: { host: CDN, pathPrefix: '/offer' },
      via: { on: { host: SITE, pathPrefix: '/step' }, click: '#next' },
    },
  ]);
  expect(result.html).toContain('Offer');
  expect(network.paths(SITE)).toEqual(['/', '/step/one']);
  expect(network.paths(CDN)).toEqual(['/offer']);
});

it('skips the intermediate phase when the first click already lands on the destination', async () => {
  network.routes.set(`${SITE}/`, reply(200, `<a id="start" href="https://${CDN}/offer">Start</a>`));
  network.routes.set(`${CDN}/offer`, reply(200, '<p>Offer</p>'));

  const result = await interact([
    {
      click: '#start',
      destination: { host: CDN, pathPrefix: '/offer' },
      via: { on: { host: SITE, pathPrefix: '/step' }, click: '#next' },
    },
  ]);
  expect(result.html).toContain('Offer');
  expect(network.paths(SITE)).toEqual(['/']);
});

it('refuses an intermediate anchor that leads outside the declared destination before requesting it', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="start" href="/step/one">Start</a>'));
  network.routes.set(`${SITE}/step/one`, reply(200, '<a id="next" href="/wrong">Next</a>'));

  await expect(
    interact([
      {
        click: '#start',
        destination: { host: CDN, pathPrefix: '/offer' },
        via: { on: { host: SITE, pathPrefix: '/step' }, click: '#next' },
      },
    ]),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(CDN)).toEqual([]);
});

it.each([
  ['a non-anchor control', '<button id="next">Next</button>', 'ACCESS_DENIED'],
  [
    'several matching links',
    `<a class="next" href="https://${CDN}/offer">A</a><a class="next" href="https://${CDN}/offer">B</a>`,
    'PARSE_FAILED',
  ],
])('refuses %s as an intermediate fallback link', async (_label, markup, code) => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="start" href="/step/one">Start</a>'));
  network.routes.set(`${SITE}/step/one`, reply(200, `<main>${markup}</main>`));

  await expect(
    interact(
      [
        {
          click: '#start',
          destination: { host: CDN, pathPrefix: '/offer' },
          via: {
            on: { host: SITE, pathPrefix: '/step' },
            click: markup.includes('class="next"') ? '.next' : '#next',
          },
        },
      ],
      8000,
    ),
  ).rejects.toMatchObject({ code });
  expect(network.paths(CDN)).toEqual([]);
});

it('times out without clicking when the intermediate fallback never becomes visible', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="start" href="/step/one">Start</a>'));
  network.routes.set(`${SITE}/step/one`, reply(200, '<main>No control here</main>'));

  await expect(
    interact(
      [
        {
          click: '#start',
          destination: { host: CDN, pathPrefix: '/offer' },
          via: { on: { host: SITE, pathPrefix: '/step' }, click: '#missing' },
        },
      ],
      4000,
    ),
  ).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(network.paths(CDN)).toEqual([]);
});

it('refuses an undeclared via host and an undeclared navigate host before any request', async () => {
  const viaForeign = {
    click: '#start',
    destination: { host: CDN },
    via: { on: { host: OTHER }, click: '#next' },
  } satisfies BrowserStep;
  await expect(interact([viaForeign])).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.received).toEqual([]);
});

it('succeeds when automatic navigation starts during fallback activation', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="start" href="/step/one">Start</a>'));
  network.routes.set(
    `${SITE}/step/one`,
    reply(
      200,
      `<main><a id="next" href="https://${CDN}/offer">Next</a>
       <script>
         window.addEventListener('pointerdown', () => {
           location.replace('https://${CDN}/offer');
         }, { once: true, capture: true });
       </script></main>`,
    ),
  );
  network.routes.set(`${CDN}/offer`, reply(200, '<p id="offer">Offer</p>'));

  const result = await interact([
    {
      click: '#start',
      destination: { host: CDN, pathPrefix: '/offer' },
      via: { on: { host: SITE, pathPrefix: '/step' }, click: '#next' },
    },
  ]);
  expect(result.html).toContain('Offer');
  expect(network.paths(CDN)).toEqual(['/offer']);
});

it('succeeds when automatic navigation lands during the fallback control checks', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="start" href="/step/one">Start</a>'));
  network.routes.set(
    `${SITE}/step/one`,
    reply(
      200,
      `<main></main>
       <script>
         setTimeout(() => {
           const a = document.createElement('a');
           a.id = 'next';
           a.href = 'https://${CDN}/offer';
           a.style.display = 'block';
           a.textContent = 'Next';
           document.querySelector('main').append(a);
           requestAnimationFrame(() => requestAnimationFrame(() => {
             location.href = 'https://${CDN}/offer';
           }));
         }, 150);
       </script>`,
    ),
  );
  network.routes.set(`${CDN}/offer`, reply(200, '<p id="offer">Offer</p>'));

  const result = await interact([
    {
      click: '#start',
      destination: { host: CDN, pathPrefix: '/offer' },
      via: { on: { host: SITE, pathPrefix: '/step' }, click: '#next' },
    },
  ]);
  expect(result.html).toContain('Offer');
  expect(network.paths(CDN)).toEqual(['/offer']);
});
