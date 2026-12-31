import type { BrowserStep, ProviderManifestInput } from '@trickstarr/sdk';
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

const JUMP = 'redirect.fixture.example';
const SHORT = `https://${JUMP}/fixture`;
const scope = { source: SITE, via: JUMP, destination: CDN };
const capabilities = {
  transports: ['http', 'browser-session'] as const,
  pagination: { mode: 'none' as const },
  searchFields: [],
};
const step: BrowserStep = {
  click: '#start',
  destination: { host: CDN, pathPrefix: '/offer' },
  via: {
    on: { host: SITE, pathPrefix: '/intermediate' },
    click: '#link',
    redirect: { host: JUMP, anchor: 'main > a#link[href]' },
  },
};

let network: FixtureNetwork;
let under: ReturnType<typeof startRuntime>;

beforeAll(async () => {
  network = await startFixtureNetwork([JUMP]);
});
beforeEach(() => {
  under = startRuntime(network);
  network.routes.set(`${SITE}/`, reply(200, '<a id="start" href="/intermediate">Start</a>'));
  serveLink();
  network.routes.set(`${JUMP}/fixture`, reply(302, '', { location: `//${CDN}/offer` }));
  network.routes.set(`${CDN}/offer`, reply(200, '<p id="offer">Offer</p>'));
});
afterEach(async () => {
  await under.runtime.close(0);
  network.reset();
});
afterAll(() => network.close());

function serveLink(markup = '', href = SHORT) {
  network.routes.set(
    `${SITE}/intermediate`,
    reply(200, `<main><a id="link" href="${href}">Continue</a>${markup}</main>`),
  );
}

async function interact(
  steps: BrowserStep[] = [step],
  fields: Partial<ProviderManifestInput> = {},
  signal = new AbortController().signal,
) {
  const scraper = under.scraper(
    'scoped',
    { capabilities, redirectHops: [scope], ...fields },
    signal,
    8000,
  );
  if (scraper.interact === undefined) throw new Error('Interactive scraper unavailable');
  return scraper.interact({ host: SITE, path: '/', steps });
}

it('follows one declared jump with no browser credentials and refuses same-URL subresources and other frames', async () => {
  serveLink(`<iframe src="${SHORT}"></iframe><script>
    fetch('${SHORT}', {mode:'no-cors', method:'POST', body:'fixture'}).catch(() => {});
    fetch('${SHORT}').catch(() => {});
  </script>`);
  network.routes.set(
    `${CDN}/offer`,
    reply(
      200,
      `<body><script>
    fetch('${SHORT}').catch(() => {}).finally(() => {
      const p = document.body.appendChild(document.createElement('p'));
      p.id = 'ready';
      p.textContent = 'Ready';
    });
  </script></body>`,
    ),
  );
  const result = await interact([
    { ...step, destination: { ...step.destination, waitForSelector: '#ready' } },
  ]);
  expect(result.html).toContain('id="ready"');
  const jump = network.received.filter(({ host }) => host === JUMP);
  expect(jump).toHaveLength(1);
  expect(jump[0]).toMatchObject({ method: 'GET', url: '/fixture', body: '' });
  if (jump[0] === undefined) throw new Error('Jump not received');
  expect(jump[0].headers).not.toHaveProperty('cookie');
  expect(jump[0].headers).not.toHaveProperty('authorization');
  expect(jump[0].headers).not.toHaveProperty('referer');
  expect(jump[0].headers).not.toHaveProperty('sec-fetch-dest');
  expect(network.paths(CDN)).toEqual(['/offer']);
});

it.each([
  ['another declared page host', 302, `https://${SITE}/wrong`],
  ['a foreign host', 302, `https://${OTHER}/wrong`],
  ['a relative same-host chain', 302, '/second-hop'],
  ['plain HTTP', 302, `http://${CDN}/offer`],
  ['another port', 302, `https://${CDN}:8443/offer`],
  ['wrong path', 302, `https://${CDN}/wrong`],
  ['HTML instead of redirection', 200, `https://${CDN}/offer`],
])('rejects %s before sending a destination request', async (_label, status, location) => {
  network.routes.set(
    `${JUMP}/fixture`,
    reply(status, '<script>throw Error("never runs")</script>', { location }),
  );
  await expect(interact()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(JUMP)).toEqual(['/fixture']);
  expect(network.paths(CDN)).toEqual([]);
  expect(network.paths(OTHER)).toEqual([]);
  expect(network.paths(SITE)).toEqual(['/', '/intermediate']);
});

it('never sends a GET if an event handler changes the anchor during activation', async () => {
  serveLink(`<script>
    document.getElementById('link').addEventListener('click', event => {
      event.currentTarget.href = '${SHORT}-changed';
      event.currentTarget.href = '${SHORT}';
    });
  </script>`);
  await expect(interact()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(JUMP)).toEqual([]);
});

it('rejects private DNS answers for the one-hop host', async () => {
  network.dns.set(JUMP, ['127.0.0.1']);
  await expect(interact()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(JUMP)).toEqual([]);
  expect(network.paths(CDN)).toEqual([]);
});

it('does not reuse a hop even when a later step names the same link', async () => {
  network.routes.set(
    `${CDN}/offer`,
    reply(200, `<a id="back" href="https://${SITE}/intermediate">Back</a>`),
  );
  await expect(interact([step, { ...step, click: '#back' }])).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(network.paths(JUMP)).toEqual(['/fixture']);
  expect(network.paths(CDN)).toEqual(['/offer']);
});

it('requires an approved exact triple and keeps the jump outside normal fetches', async () => {
  await expect(interact([step], { redirectHops: undefined })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  await expect(
    interact([step], { redirectHops: [{ ...scope, destination: SITE }] }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(
    under
      .scraper('scoped', { capabilities, redirectHops: [scope] })
      .fetch({ host: JUMP, path: '/fixture' }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.received).toEqual([]);
});

const sameHostScope = { source: SITE, via: SITE, destination: CDN, pathPrefix: '/go' };
const sameHostStep: BrowserStep = {
  ...step,
  via: {
    on: { host: SITE, pathPrefix: '/intermediate' },
    click: '#link',
    redirect: { host: SITE, anchor: 'main > a#link[href]', pathPrefix: '/go' },
  },
};

it('follows a published redirect inside the approved path on the checkpoint host', async () => {
  serveLink('', '/go/fixture');
  network.routes.set(`${SITE}/go/fixture`, reply(302, '', { location: `//${CDN}/offer` }));
  const result = await interact([sameHostStep], { redirectHops: [sameHostScope] });
  expect(result.html).toContain('Offer');
  expect(network.paths(SITE)).toEqual(['/', '/intermediate', '/go/fixture']);
  expect(network.paths(CDN)).toEqual(['/offer']);
});

it('rejects a same-host jump outside the path segment before requesting it', async () => {
  serveLink('', '/go-other/fixture');
  await expect(interact([sameHostStep], { redirectHops: [sameHostScope] })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(network.paths(SITE)).toEqual(['/', '/intermediate']);
  expect(network.paths(CDN)).toEqual([]);
});

it('requires the requested redirect prefix to match the manifest approval', async () => {
  await expect(
    interact([sameHostStep], { redirectHops: [{ ...sameHostScope, pathPrefix: '/other' }] }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.received).toEqual([]);
});

it('cancels the one-hop socket before any destination request', async () => {
  let opened = false;
  let closed = false;
  network.routes.set(`${JUMP}/fixture`, (_request, response) => {
    opened = true;
    response.once('close', () => {
      closed = true;
    });
  });
  const controller = new AbortController();
  const pending = expect(interact([step], {}, controller.signal)).rejects.toMatchObject({
    code: 'CANCELLED',
  });
  await expect.poll(() => opened).toBe(true);
  controller.abort();
  await pending;
  await expect.poll(() => closed).toBe(true);
  expect(network.paths(CDN)).toEqual([]);
});

it('rejects multiple Location values without contacting an offer', async () => {
  network.routes.set(`${JUMP}/fixture`, (_request, response) => {
    response.writeHead(302, [
      'Location',
      `https://${CDN}/offer`,
      'Location',
      `https://${OTHER}/offer`,
    ]);
    response.end();
  });
  await expect(interact()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(CDN)).toEqual([]);
  expect(network.paths(OTHER)).toEqual([]);
});

it('never lets an unguarded click target start a same-host jump request when the guard rejects it', async () => {
  network.routes.set(
    `${SITE}/intermediate`,
    reply(
      200,
      '<main><a id="link" href="/go/fixture">First</a><a id="other" href="/go/fixture">Second</a></main>',
    ),
  );
  network.routes.set(`${SITE}/go/fixture`, reply(302, '', { location: `https://${CDN}/offer` }));

  await expect(
    interact(
      [
        {
          ...sameHostStep,
          via: {
            on: { host: SITE, pathPrefix: '/intermediate' },
            click: '#other',
            redirect: { host: SITE, anchor: 'main > a#link[href]', pathPrefix: '/go' },
          },
        },
      ],
      { redirectHops: [sameHostScope] },
    ),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(SITE)).toEqual(['/', '/intermediate']);
  expect(network.paths(CDN)).toEqual([]);
});

it('never lets native navigation run when mousedown changes and restores the guarded anchor', async () => {
  serveLink(
    `<script>
      const anchor = document.getElementById('link');
      anchor.addEventListener('mousedown', () => {
        anchor.href = '/go/fixture-elsewhere';
        anchor.href = '/go/fixture';
      });
    </script>`,
    '/go/fixture',
  );
  network.routes.set(`${SITE}/go/fixture`, reply(302, '', { location: `https://${CDN}/offer` }));

  await expect(interact([sameHostStep], { redirectHops: [sameHostScope] })).rejects.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(network.paths(SITE)).toEqual(['/', '/intermediate']);
  expect(network.paths(CDN)).toEqual([]);
});
