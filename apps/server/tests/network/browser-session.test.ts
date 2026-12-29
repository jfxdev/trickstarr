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
  expect(network.received).toEqual([]);
});

it('clicks an actionable popup link, waits for a disabled control to become actionable, and keeps cookies host-only', async () => {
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
    expect(Date.now() - offeredAt).toBeGreaterThanOrEqual(250);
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

  // The next session runs in a fresh context with no leftover cookies.
  const isolated = () => network.received.filter(({ url }) => url === '/next').at(-1);
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next">Next</a>'));
  network.routes.set(`${SITE}/next`, reply(200, 'new context'));
  await expect(interact(action())).resolves.toMatchObject({ status: 200 });
  expect(isolated()?.headers.cookie).toBeUndefined();
  expect(under.runtime.status('session').active).toBe(0);
});

it('supports explicit index selection and rejects path prefix confusion', async () => {
  network.routes.set(
    `${SITE}/`,
    reply(200, '<a class="item" href="/wrong">First</a><a class="item" href="/next/ok">Second</a>'),
  );
  network.routes.set(`${SITE}/next/ok`, reply(200, '<p id="done">second</p>'));
  const result = await interact({
    host: SITE,
    path: '/',
    steps: [
      {
        click: 'a.item',
        index: 1,
        destination: { host: SITE, pathPrefix: '/next', waitForSelector: '#done' },
      },
    ],
  });
  expect(result.html).toContain('second');

  // Segment-bounded pathPrefix: /next-other does not satisfy /next.
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next-other">Trap</a>'));
  network.routes.set(`${SITE}/next-other`, reply(200, '<p>wrong</p>'));
  await expect(interact(action(), undefined, 2000)).rejects.toMatchObject({ code: 'TIMEOUT' });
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
      steps: [action(SIBLING).steps[0], { click: '#finish', destination: { host: SIBLING } }],
    },
    controller.signal,
  );
  const done = expect(received).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect.poll(() => network.paths(SIBLING)).toContain('/check');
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
  ['non-443 port', `https://${SITE}:8443/next`, false],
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
  expect(under.runtime.status('session').active).toBe(0);
});

it.each([
  [401, {}, 'ACCESS_DENIED', 'blocked'],
  [403, {}, 'ACCESS_DENIED', 'blocked'],
  [451, {}, 'ACCESS_DENIED', 'blocked'],
  [429, { 'retry-after': '120' }, 'RATE_LIMITED', 'rate-limited'],
  [403, { 'cf-mitigated': 'challenge' }, 'CHALLENGE_REQUIRED', 'blocked'],
] as const)(
  'aborts the session on %i refusal and places the source in cooldown',
  async (status, headers, code, health) => {
    network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next">Next</a>'));
    network.routes.set(`${SITE}/next`, reply(status, '<p>refused</p>', headers));
    await expect(interact(action())).rejects.toMatchObject({ code });
    expect(under.runtime.status('session').health).toBe(health);
    expect(under.runtime.status('session').active).toBe(0);
  },
);

it('stops immediately on a redirect carrying challenge headers', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/leave">Next</a>'));
  network.routes.set(
    `${SITE}/leave`,
    reply(302, '', { location: '/next', 'cf-mitigated': 'challenge' }),
  );
  network.routes.set(`${SITE}/next`, reply(200, '<p>should not load</p>'));
  await expect(interact(action())).rejects.toMatchObject({ code: 'CHALLENGE_REQUIRED' });
  expect(under.runtime.status('session').health).toBe('blocked');
  expect(under.runtime.status('session').active).toBe(0);
});

it('fails fast when minDelayMs exceeds the remaining deadline and waits when within deadline', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next">Next</a>'));
  await expect(
    interact(
      {
        host: SITE,
        path: '/',
        steps: [
          { click: '#next', minDelayMs: 5000, destination: { host: SITE, pathPrefix: '/next' } },
        ],
      },
      undefined,
      1500,
    ),
  ).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(under.runtime.status('session').active).toBe(0);

  network.routes.set(`${SITE}/next`, reply(200, '<p id="ok">waited</p>'));
  const startedAt = Date.now();
  const result = await interact(
    {
      host: SITE,
      path: '/',
      steps: [
        {
          click: '#next',
          minDelayMs: 120,
          destination: { host: SITE, pathPrefix: '/next', waitForSelector: '#ok' },
        },
      ],
    },
    undefined,
    5000,
  );
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(110);
  expect(result.html).toContain('waited');
});

it('closes unrequested popups and enforces the session byte budget', async () => {
  await under.runtime.close(0);
  under = startRuntime(network, { renderMaxBytes: 512 });
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next">Next</a>'));
  network.routes.set(`${SITE}/next`, reply(200, `<p>${'x'.repeat(1024)}</p>`));
  await expect(interact(action())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(under.runtime.status('session').active).toBe(0);

  await under.runtime.close(0);
  under = startRuntime(network);
  network.routes.set(
    `${SITE}/`,
    reply(200, '<a id="next" href="/next">Next</a><script>window.open("/extra");</script>'),
  );
  network.routes.set(`${SITE}/next`, reply(200, '<p id="ok">main</p>'));
  const result = await interact(action());
  expect(result.html).toContain('main');
  expect(network.paths(SITE)).not.toContain('/extra');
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

it('enforces request budget exhaustion in interactive sessions', async () => {
  await under.runtime.close(0);
  under = startRuntime(network, { renderMaxRequests: 2 });
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/step1">Next</a>'));
  network.routes.set(`${SITE}/step1`, reply(302, '', { location: '/next' }));
  network.routes.set(`${SITE}/next`, reply(200, '<p>too many</p>'));
  await expect(interact(action())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(under.runtime.status('session').active).toBe(0);
});

it('enforces byte limits and rejects non-identity response encoding in sessions', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" target="_blank" href="/next">Next</a>'));
  network.routes.set(
    `${SITE}/next`,
    reply(200, gzipSync('x'.repeat(1024)), { 'content-encoding': 'gzip' }),
  );
  await expect(interact(action(SITE, true))).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(network.received.at(-1)?.headers['accept-encoding']).toBe('identity');
  expect(under.runtime.status('session').active).toBe(0);
});

it('cancels browser downloads and enforces maxResponseBytes on the final snapshot', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/file">Download</a>'));
  network.routes.set(
    `${SITE}/file`,
    reply(200, 'binary-data', {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="file.bin"',
    }),
  );
  await expect(interact(action())).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(under.runtime.status('session').active).toBe(0);

  await under.runtime.close(0);
  under = startRuntime(network, { maxResponseBytes: 64, renderMaxBytes: 100_000 });
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/big">Next</a>'));
  network.routes.set(`${SITE}/big`, reply(200, `<p>${'x'.repeat(256)}</p>`));
  await expect(
    interact({
      host: SITE,
      path: '/',
      steps: [{ click: '#next', destination: { host: SITE } }],
    }),
  ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(under.runtime.status('session').active).toBe(0);
});

it('refuses magnet, download, POST form, and external GET form controls before clicking', async () => {
  for (const control of [
    '<a href="magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567"><span id="next">Read</span></a>',
    '<a href="/next" download><span id="next">Read</span></a>',
    '<form method="post" action="/next"><button id="next" type="submit">Send</button></form>',
    `<form method="get" action="https://${OTHER}/next"><input id="next" type="submit" value="Go"></form>`,
  ]) {
    network.routes.set(`${SITE}/`, reply(200, control));
    await expect(interact(action())).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(network.paths(SITE)).not.toContain('/next');
    expect(network.paths(OTHER)).toEqual([]);
  }
});

it('allows a same-host GET form submission to a declared destination', async () => {
  network.routes.set(
    `${SITE}/`,
    reply(200, '<form method="get" action="/next"><button id="next">Go</button></form>'),
  );
  network.routes.set(`${SITE}/next`, reply(200, '<p id="ok">submitted</p>'));
  const result = await interact(action());
  expect(result.html).toContain('submitted');
});

it('never logs cookies, query secrets or raw HTML during interactive sessions', async () => {
  network.routes.set(
    `${SITE}/`,
    reply(200, '<a id="next" href="/next?token=secret-value">Next</a>', {
      'set-cookie': 'session=super-secret-cookie; Secure; HttpOnly',
    }),
  );
  network.routes.set(`${SITE}/next`, reply(200, '<p id="done">private-html-marker</p>'));
  await interact({
    host: SITE,
    path: '/',
    query: { q: 'query-secret-value' },
    steps: [{ click: '#next', destination: { host: SITE, pathPrefix: '/next' } }],
  });
  const logged = JSON.stringify(under.logger.entries);
  expect(logged).not.toContain('super-secret-cookie');
  expect(logged).not.toContain('secret-value');
  expect(logged).not.toContain('query-secret-value');
  expect(logged).not.toContain('private-html-marker');
});

it('keeps a refusal a refusal when the source compresses it', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next">Next</a>'));
  network.routes.set(
    `${SITE}/next`,
    reply(429, gzipSync('slow down'), { 'content-encoding': 'gzip', 'retry-after': '120' }),
  );
  await expect(interact(action())).rejects.toMatchObject({
    code: 'RATE_LIMITED',
    retry: { retryAfterMs: 120_000 },
  });
  expect(under.runtime.status('session').health).toBe('rate-limited');
});

it('ends a wait as soon as the source refuses, without clicking', async () => {
  network.routes.set(
    `${SITE}/`,
    reply(200, '<script>setTimeout(() => { location.href = "/limit"; }, 200);</script>'),
  );
  network.routes.set(`${SITE}/limit`, reply(429, '<a id="next" href="/next">Next</a>'));
  const startedAt = Date.now();
  await expect(
    interact(
      { ...action(), steps: [{ ...action().steps[0], minDelayMs: 10_000 }] },
      undefined,
      15_000,
    ),
  ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  expect(Date.now() - startedAt).toBeLessThan(8000);
  expect(network.paths(SITE)).not.toContain('/next');
  expect(under.runtime.status('session').active).toBe(0);
});

it('refuses a control that is not unique, and does not blame the source', async () => {
  network.routes.set(
    `${SITE}/`,
    reply(200, '<a class="item" href="/next">1</a><a class="item" href="/next">2</a>'),
  );
  await expect(
    interact({ ...action(), steps: [{ ...action().steps[0], click: '.item' }] }),
  ).rejects.toMatchObject({ code: 'PARSE_FAILED' });
  expect(network.paths(SITE)).toEqual(['/']);
  expect(under.runtime.status('session').health).toBe('healthy');
});

it('does not click on a document that the step did not expect', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<script>location.href = "/moved";</script>'));
  network.routes.set(`${SITE}/moved`, reply(200, '<a id="next" href="/next">Next</a>'));
  await expect(interact(action())).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(SITE)).not.toContain('/next');
});

it.each([
  ['a script', `<button id="next" onclick="location.href='https://${OTHER}/next'">Go</button>`],
  [
    'a posted form',
    `<form id="f" method="post" action="/next"></form>
    <button id="next" type="button" onclick="document.getElementById('f').submit()">Go</button>`,
  ],
])('refuses a click that leaves through %s', async (_name, control) => {
  network.routes.set(`${SITE}/`, reply(200, control));
  await expect(interact(action())).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.received.map(({ host, url }) => host + url)).toEqual([`${SITE}/`]);
  expect(under.runtime.status('session').active).toBe(0);
});

it('never contacts another host for a frame, script or image of a session', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next">Next</a>'));
  network.routes.set(
    `${SITE}/next`,
    reply(
      200,
      `<iframe src="https://${OTHER}/frame"></iframe><iframe src="/hop"></iframe>
      <script src="https://${OTHER}/code.js"></script><img src="/pixel.png"><p>done</p>`,
    ),
  );
  network.routes.set(`${SITE}/hop`, reply(302, '', { location: `https://${OTHER}/frame` }));
  const result = await interact(action());
  expect(result.html).toContain('done');
  expect(network.paths(OTHER)).toEqual([]);
  expect(network.paths(SITE)).not.toContain('/pixel.png');
});

it('ends when a click opens a window at another host', async () => {
  network.routes.set(
    `${SITE}/`,
    reply(
      200,
      `<button id="next">Open</button><script>
      document.getElementById('next').onclick = () => {
        window.open('https://${OTHER}/ad');
        window.open('/next');
      };
    </script>`,
    ),
  );
  network.routes.set(`${SITE}/next`, reply(200, 'second window'));
  await expect(interact(action(SITE, true))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(network.paths(OTHER)).toEqual([]);
  expect(under.runtime.status('session').active).toBe(0);
});

it('returns the document that follows the click, also if the page before matches the destination', async () => {
  // The page leaves a little later, so nothing is under way yet when the click is done.
  network.routes.set(
    `${SITE}/`,
    reply(
      200,
      `<button id="next" onclick="setTimeout(() => { location.href = '/after'; }, 300)">Next</button>`,
    ),
  );
  network.routes.set(`${SITE}/after`, reply(200, '<p>the document after</p>'));
  const steps = [{ click: '#next', destination: { host: SITE } }];
  const result = await interact({ host: SITE, path: '/', steps });
  expect(result.html).toContain('the document after');
});

it('does not take a change of the same document for the next one', async () => {
  network.routes.set(
    `${SITE}/`,
    reply(200, `<button id="next" onclick="history.pushState({}, '', '/next')">Next</button>`),
  );
  await expect(interact(action(), undefined, 1500)).rejects.toMatchObject({ code: 'TIMEOUT' });
});

it('clicks where the redirects of the first page led', async () => {
  network.routes.set(`${SITE}/`, reply(302, '', { location: `https://${CDN}/start/` }));
  network.routes.set(
    `${CDN}/start/`,
    reply(200, `<a id="next" href="https://${SITE}/next">Next</a>`),
  );
  network.routes.set(`${SITE}/next`, reply(200, 'arrived'));
  expect((await interact(action())).html).toContain('arrived');
});

it.each(['/café', '/a/../caf%C3%A9'])('understands the path prefix %s', async (pathPrefix) => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/caf%C3%A9/1">Next</a>'));
  network.routes.set(`${SITE}/caf%C3%A9/1`, reply(200, 'arrived'));
  const steps = [{ click: '#next', destination: { host: SITE, pathPrefix } }];
  expect((await interact({ host: SITE, path: '/', steps })).html).toContain('arrived');
});

const CHALLENGE = '<title>Just a moment</title><script>window._cf_chl_opt = {}</script>';

it.each([
  ['a script with 401', '<script src="/part"></script>', reply(401), 'ACCESS_DENIED', 'blocked'],
  ['a script with 403', '<script src="/part"></script>', reply(403), 'ACCESS_DENIED', 'blocked'],
  ['a frame with 451', '<iframe src="/part"></iframe>', reply(451), 'ACCESS_DENIED', 'blocked'],
  [
    'a request with 429',
    '<script>fetch("/part");</script>',
    reply(429, '', { 'retry-after': '120' }),
    'RATE_LIMITED',
    'rate-limited',
  ],
  [
    'a worker with 429, which interception does not report',
    `<script>new SharedWorker(URL.createObjectURL(
      new Blob(["fetch('https://${SITE}/part')"], { type: 'text/javascript' })));</script>`,
    reply(429),
    'RATE_LIMITED',
    'rate-limited',
  ],
  [
    'a compressed 429',
    '<script src="/part"></script>',
    reply(429, gzipSync('slow down'), { 'content-encoding': 'gzip' }),
    'RATE_LIMITED',
    'rate-limited',
  ],
  [
    'a request with a challenge in its body',
    '<script>fetch("/part");</script>',
    reply(403, CHALLENGE),
    'CHALLENGE_REQUIRED',
    'blocked',
  ],
  [
    'a request with a challenge and status 200',
    '<script>fetch("/part");</script>',
    reply(200, CHALLENGE),
    'CHALLENGE_REQUIRED',
    'blocked',
  ],
  [
    'a frame with a challenge and status 200',
    '<iframe src="/part"></iframe>',
    reply(200, CHALLENGE),
    'CHALLENGE_REQUIRED',
    'blocked',
  ],
] as const)(
  'ends when the source refuses %s, and lets it cool down',
  async (_name, part, answer, code, health) => {
    network.routes.set(`${SITE}/`, reply(200, `${part}<a id="next" href="/next">Next</a>`));
    network.routes.set(`${SITE}/part`, answer);
    network.routes.set(`${SITE}/next`, reply(200, 'must not be reached'));
    const steps = [{ ...action().steps[0], minDelayMs: 3000 }];
    await expect(interact({ ...action(), steps })).rejects.toMatchObject({ code });
    expect(network.paths(SITE)).toEqual(['/', '/part']);
    expect(under.runtime.status('session')).toMatchObject({ health, active: 0 });
  },
);

it.each([404, 500])('goes on when a script merely fails with %i', async (status) => {
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next">Next</a>'));
  network.routes.set(`${SITE}/next`, reply(200, '<script src="/part"></script><p>done</p>'));
  network.routes.set(`${SITE}/part`, reply(status));
  expect((await interact(action())).html).toContain('done');
  expect(under.runtime.status('session').health).toBe('healthy');
});

it('leaves a render as it was: a refused script does not end it', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<script src="/part"></script><p>done</p>'));
  network.routes.set(`${SITE}/part`, reply(429));
  const page = await under.scraper().render({ host: SITE, path: '/' });
  expect(page.html).toContain('done');
  expect(under.runtime.status('sample').health).toBe('healthy');
});
