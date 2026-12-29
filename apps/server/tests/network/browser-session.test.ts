import { gzipSync } from 'node:zlib';
import type { InteractiveRequest, ScopedScraper } from '@trickstarr/sdk';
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

const SIBLING = 'nested.site.fixture.example';
const capabilities = {
  transports: ['browser-session'] as const,
  pagination: { mode: 'none' as const },
  searchFields: [],
};
let network: FixtureNetwork;
let under: ReturnType<typeof startRuntime>;

beforeAll(async () => {
  network = await startFixtureNetwork([SIBLING]);
});
beforeEach(() => {
  under = startRuntime(network);
});
afterEach(async () => {
  await under.runtime.close(0);
  network.reset();
});
afterAll(() => network.close());

function session(scraper: ScopedScraper) {
  const interact = scraper.interact?.bind(scraper);
  if (interact === undefined) throw new Error('Browser session transport is missing');
  return interact;
}

function interact(request: InteractiveRequest, signal?: AbortSignal, timeoutMs?: number) {
  const scraper = under.scraper(
    'session',
    { capabilities, allowedHosts: [SITE, CDN, SIBLING] },
    signal,
    timeoutMs ?? 6000,
  );
  return session(scraper)(request);
}

const action = (host = SITE, popup = false) => ({
  host: SITE,
  path: '/',
  steps: [{ click: '#next', popup, destination: { host, pathPrefix: '/next' } }] as const,
});

it('requires opt-in and validates every declared destination before opening a page', async () => {
  await expect(session(under.scraper())(action())).rejects.toMatchObject({
    code: 'UNSUPPORTED_CAPABILITY',
  });
  await expect(interact(action(OTHER))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(
    interact({ ...action(), steps: [{ ...action().steps[0], click: '#next >> text=unsafe' }] }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  await expect(
    interact({
      ...action(),
      steps: [
        {
          ...action().steps[0],
          via: { on: { host: OTHER, pathPrefix: '/intermediate' }, click: '#continue' },
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.received).toEqual([]);
});

it('clicks an actionable popup link, waits for a disabled control to become actionable, and carries same-host session state', async () => {
  network.routes.set(
    `${SITE}/`,
    reply(200, `<a id="next" target="_blank" href="/open">Open</a>`, {
      'set-cookie': 'fixture-session=1; Secure; HttpOnly; SameSite=Lax',
      'referrer-policy': 'unsafe-url',
    }),
  );
  network.routes.set(`${SITE}/open`, (request, response) => {
    expect(request.headers.cookie).toBe('fixture-session=1');
    reply(302, '', { location: `https://${CDN}/offer` })(request, response);
  });
  let offeredAt = 0;
  network.routes.set(`${CDN}/offer`, (request, response) => {
    offeredAt = Date.now();
    expect(request.headers.cookie).toBeUndefined();
    expect(request.headers.referer).toBeUndefined();
    reply(
      200,
      `<button id="continue" disabled>Continue</button>
      <script>
        const button = document.getElementById('continue');
        button.onclick = () => { location.href = 'https://${SITE}/next'; };
        setTimeout(() => { button.disabled = false; }, 300);
      </script>`,
    )(request, response);
  });
  network.routes.set(`${SITE}/next`, (request, response) => {
    expect(Date.now() - offeredAt).toBeGreaterThanOrEqual(300);
    expect(request.headers.cookie).toBe('fixture-session=1');
    reply(200, '<p id="complete">done</p>')(request, response);
  });
  const result = await interact({
    host: SITE,
    path: '/',
    steps: [
      { click: '#next', popup: true, destination: { host: CDN, pathPrefix: '/offer' } },
      {
        click: '#continue',
        destination: { host: SITE, pathPrefix: '/next', waitForSelector: '#complete' },
      },
    ],
  });
  expect(result.html).toContain('done');
  expect(network.paths(SITE)).toEqual(['/', '/open', '/next']);
  expect(network.paths(CDN)).toEqual(['/offer']);

  const isolated = () => network.received.filter(({ url }) => url === '/next').at(-1);
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next">Next</a>'));
  network.routes.set(`${SITE}/next`, reply(200, 'new context'));
  await expect(interact(action())).resolves.toMatchObject({ status: 200 });
  expect(isolated()?.headers.cookie).toBeUndefined();
  expect(under.runtime.status('session').active).toBe(0);
});

it('drops domain-wide cookies even for a declared sibling and strips source authorization', async () => {
  network.routes.set(
    `${SITE}/`,
    reply(
      200,
      `<script>
      document.cookie = 'wide=1; Domain=${SITE}; Secure';
      document.cookie = 'local=1; Secure';
    </script><a id="next" href="https://${SIBLING}/next">Next</a>`,
    ),
  );
  network.routes.set(
    `${SIBLING}/next`,
    reply(200, '<script>fetch("/check", {headers:{Authorization:"fixture"}});</script><p>done</p>'),
  );
  network.routes.set(`${SIBLING}/check`, reply(200, 'checked'));
  const controller = new AbortController();
  const received = interact(
    {
      ...action(SIBLING),
      steps: [
        action(SIBLING).steps[0],
        {
          click: '#finish',
          destination: { host: SIBLING },
        },
      ],
    },
    controller.signal,
  );
  const done = expect(received).rejects.toMatchObject({ code: 'CANCELLED' });
  // The page with no finishing action stays open long enough for its script to ask.
  // Its own request still goes through the same egress policy.
  await expect.poll(() => network.paths(SIBLING)).toContain('/check');
  // The callback cannot use a broad Domain cookie created by the opener.
  expect(
    network.received.every(
      (request) =>
        request.headers.cookie === undefined && request.headers.authorization === undefined,
    ),
  ).toBe(true);
  controller.abort();
  await done;
});

it.each([
  ['unknown host', `https://${OTHER}/next`, false],
  ['unknown popup host', `https://${OTHER}/next`, true],
  ['private DNS', `https://${CDN}/next`, false],
  ['private popup DNS', `https://${CDN}/next`, true],
  ['HTTP', `http://${SITE}/next`, false],
])('refuses navigation to %s after a click', async (_name, destination, popup) => {
  network.dns.set(CDN, ['127.0.0.1']);
  network.routes.set(
    `${SITE}/`,
    reply(200, `<a id="next" ${popup ? 'target="_blank"' : ''} href="/leave">Next</a>`),
  );
  network.routes.set(`${SITE}/leave`, reply(302, '', { location: destination }));
  await expect(interact(action(CDN, popup))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(OTHER)).toEqual([]);
  expect(network.paths(CDN)).toEqual([]);
  expect(network.received.every(({ url }) => url !== '/next')).toBe(true);
});

it.each(['cancel', 'timeout'])(
  'does not click a disabled button after %s and returns its slot',
  async (end) => {
    network.routes.set(`${SITE}/`, reply(200, '<button id="next" disabled>Wait</button>'));
    const gate = new AbortController();
    const pending = interact(action(), gate.signal, end === 'timeout' ? 1200 : 10_000);
    const finished = expect(pending).rejects.toMatchObject({
      code: end === 'timeout' ? 'TIMEOUT' : 'CANCELLED',
    });
    await expect.poll(() => network.paths(SITE)).toContain('/');
    if (end === 'cancel') gate.abort();
    await finished;
    expect(network.paths(SITE)).toEqual(['/']);
    expect(under.runtime.status('session').active).toBe(0);
  },
);

it('keeps the session byte limit even before the popup can be inspected', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" target="_blank" href="/next">Next</a>'));
  network.routes.set(
    `${SITE}/next`,
    reply(200, gzipSync('x'.repeat(1024)), {
      'content-encoding': 'gzip',
    }),
  );
  await expect(interact(action(SITE, true))).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(network.received.at(-1)?.headers['accept-encoding']).toBe('identity');
});

it('does not click a magnet or a download control', async () => {
  for (const control of [
    '<a href="magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567"><span id="next">Read</span></a>',
    '<a href="/next" download><span id="next">Read</span></a>',
  ]) {
    network.routes.set(`${SITE}/`, reply(200, control));
    await expect(interact(action())).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(network.paths(SITE)).not.toContain('/next');
  }
});
