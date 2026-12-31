import type { BrowserJsonSource, InteractiveRequest } from '@trickstarr/sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDialer } from '../../src/infrastructure/scraper/dialer.js';
import { createRenderer } from '../../src/infrastructure/scraper/renderer.js';
import { createTlsIdentity } from '../../src/infrastructure/scraper/tls-identity.js';
import { systemClock } from '../../src/infrastructure/system-clock.js';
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

const JSON_TYPE = { 'content-type': 'application/json' };
/** A synthetic signed URL whose signature makes it as long as wanted. */
const signed = (length: number) => {
  const url = `https://${CDN}/file?expires=1&signature=`;
  return url + 'a'.repeat(length - url.length);
};
const toConfig = {
  navigate: { host: SITE, path: '/config' },
  destination: { host: SITE, pathPrefix: '/config' },
};
const throughJson = (config: unknown, fromJson: BrowserJsonSource) => {
  network.routes.set(`${SITE}/`, reply(200, '<main>entry</main>'));
  network.routes.set(`${SITE}/config`, reply(200, JSON.stringify(config), JSON_TYPE));
  network.routes.set(`${CDN}/file`, reply(200, '<p>arrived</p>'));
  return interact({
    host: SITE,
    path: '/',
    steps: [toConfig, { navigate: { fromJson }, destination: { host: CDN, pathPrefix: '/file' } }],
  });
};

describe('values from nested JSON', () => {
  it('follows keys and positions to a signed URL, which arrives unchanged', async () => {
    const url = `https://${CDN}/file?token=a%2Bb%2F%3D&expires=1`;
    await throughJson(
      { data: { items: [{}, { 'the.url': url }] } },
      {
        path: ['data', 'items', 1, 'the.url'],
      },
    );
    expect(network.paths(CDN)).toEqual(['/file?token=a%2Bb%2F%3D&expires=1']);
  });

  it('still takes a string for one literal key, whatever is in it', async () => {
    await throughJson(
      { 'data.url': signed(100), data: { url: `https://${CDN}/wrong` } },
      'data.url',
    );
    expect(network.paths(CDN)).toHaveLength(1);
    expect(network.paths(CDN)[0]).toContain('/file?');
  });

  it('uses a nested value in a query', async () => {
    network.routes.set(`${SITE}/`, reply(200, '<main>entry</main>'));
    network.routes.set(`${SITE}/config`, reply(200, '{"a":[{"code":"x&y"}]}', JSON_TYPE));
    network.routes.set(`${CDN}/file`, reply(200, 'arrived'));
    await interact({
      host: SITE,
      path: '/',
      steps: [
        toConfig,
        {
          navigate: {
            ...{ host: CDN, path: '/file' },
            query: { code: { fromJson: { path: ['a', 0, 'code'] } } },
          },
          destination: { host: CDN },
        },
      ],
    });
    expect(network.paths(CDN)).toEqual(['/file?code=x%26y']);
  });

  it.each<[string, unknown, BrowserJsonSource]>([
    ['a missing key', { data: {} }, { path: ['data', 'url'] }],
    ['an inherited property', { data: {} }, { path: ['data', 'toString'] }],
    ['the inherited name of a function', { data: {} }, { path: ['data', 'valueOf', 'name'] }],
    ['an inherited property as a literal key', {}, 'toString'],
    ['a property of a string', { data: 'text' }, { path: ['data', 'length'] }],
    ['a property of an array', { data: ['a'] }, { path: ['data', 'length'] }],
    ['a position written as a key', { data: [signed(100)] }, { path: ['data', '0'] }],
    ['a position in an object', { data: { 0: signed(100) } }, { path: ['data', 0] }],
    ['a position past the end', { data: [] }, { path: ['data', 0] }],
    ['an object instead of a string', { data: { url: {} } }, { path: ['data', 'url'] }],
    ['a dotted string for a nested value', { data: { url: signed(100) } }, 'data.url'],
  ])('stops at %s', async (_name, config, source) => {
    await expect(throughJson(config, source)).rejects.toMatchObject({ code: 'PARSE_FAILED' });
    expect(network.paths(CDN)).toEqual([]);
  });

  it.each([
    [401, true],
    [8192, true],
    [8193, false],
  ])('goes to a published URL of %d characters: %s', async (length, expected) => {
    const visit = throughJson({ url: signed(length) }, 'url');
    if (expected) await expect(visit).resolves.toMatchObject({ status: 200 });
    else await expect(visit).rejects.toMatchObject({ code: 'PARSE_FAILED' });
    expect(network.paths(CDN)).toHaveLength(expected ? 1 : 0);
  });

  it('counts the length of a URL as it is sent', async () => {
    const url = `https://${CDN}/file?q=${'é'.repeat(4000)}`;
    await expect(throughJson({ url }, 'url')).rejects.toMatchObject({ code: 'PARSE_FAILED' });
    expect(network.paths(CDN)).toEqual([]);
  });

  it.each([
    ['plain HTTP', `http://${CDN}/file`],
    ['another port', `https://${CDN}:8443/file`],
    ['credentials', `https://user:secret@${CDN}/file`],
    ['an undeclared host', `https://${OTHER}/file`],
    ['a script', 'javascript:alert(1)'],
    ['a relative URL', '/file'],
  ])('refuses %s, however long URLs may be', async (_name, url) => {
    await expect(throughJson({ url }, { path: ['url'] })).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    expect(network.paths(CDN)).toEqual([]);
    expect(network.paths(OTHER)).toEqual([]);
  });

  it('refuses a redirect of a published URL to another host', async () => {
    network.routes.set(`${CDN}/file`, reply(302, '', { location: `https://${OTHER}/x` }));
    network.routes.set(`${SITE}/`, reply(200, 'entry'));
    network.routes.set(`${SITE}/config`, reply(200, `{"url":"${signed(500)}"}`, JSON_TYPE));
    await expect(
      interact({
        host: SITE,
        path: '/',
        steps: [toConfig, { navigate: { fromJson: 'url' }, destination: { host: CDN } }],
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(network.paths(OTHER)).toEqual([]);
  });
});

describe('values from the document', () => {
  const throughSelector = (html: string, attribute: string, fromSelector = '.next') => {
    network.routes.set(`${SITE}/`, reply(200, html));
    network.routes.set(`${CDN}/file`, reply(200, '<p>arrived</p>'));
    network.routes.set(`${SITE}/file`, reply(200, '<p>arrived</p>'));
    const go = (host: string) =>
      interact({
        host: SITE,
        path: '/',
        steps: [
          {
            navigate: { fromSelector, attribute },
            destination: { host, pathPrefix: '/file' },
          },
        ],
      });
    return go;
  };

  it.each([
    ['href', `<a class="next" href="https://${CDN}/file?s=a%2Bb">x</a>`],
    ['data-url', `<i class="next" data-url="https://${CDN}/file?s=a%2Bb"></i>`],
    ['content', `<meta class="next" content="https://${CDN}/file?s=a%2Bb">`],
  ])('goes to the URL in %s', async (attribute, html) => {
    await throughSelector(html, attribute)(CDN);
    expect(network.paths(CDN)).toEqual(['/file?s=a%2Bb']);
  });

  it('reads a relative URL as the page does, and waits for its element', async () => {
    await throughSelector(
      `<script>setTimeout(() => {
        const a = document.createElement('a');
        a.className = 'next'; a.setAttribute('href', 'file?x=1'); document.body.append(a);
      }, 200)</script>`,
      'href',
    )(SITE);
    expect(network.paths(SITE)).toEqual(['/', '/file?x=1']);
  });

  it('uses a short value in a query', async () => {
    network.routes.set(`${SITE}/`, reply(200, '<i id="t" data-token="a b"></i>'));
    network.routes.set(`${CDN}/file`, reply(200, 'arrived'));
    const ask = () =>
      interact({
        host: SITE,
        path: '/',
        steps: [
          {
            navigate: {
              ...{ host: CDN, path: '/file' },
              query: { t: { fromSelector: '#t', attribute: 'data-token' } },
            },
            destination: { host: CDN },
          },
        ],
      });
    await ask();
    expect(network.paths(CDN)).toEqual(['/file?t=a+b']);
    network.routes.set(`${SITE}/`, reply(200, `<i id="t" data-token="${'a'.repeat(401)}"></i>`));
    await expect(ask()).rejects.toMatchObject({ code: 'PARSE_FAILED' });
    expect(network.paths(CDN)).toHaveLength(1);
  });

  it.each([
    ['several elements', '<a class="next" href="/file"></a><a class="next" href="/file"></a>'],
    ['an element without it', '<a class="next"></a>'],
    ['an empty one', '<a class="next" href=""></a>'],
    ['a long one', `<a class="next" href="/file?${'a'.repeat(8192)}"></a>`],
  ])('stops at %s', async (_name, html) => {
    await expect(throughSelector(html, 'href')(SITE)).rejects.toMatchObject({
      code: 'PARSE_FAILED',
    });
    expect(network.paths(SITE)).toEqual(['/']);
  });

  it.each([
    ['another host', `<a class="next" href="https://${OTHER}/file"></a>`],
    ['a base elsewhere', `<base href="https://${OTHER}/"><a class="next" href="file"></a>`],
    ['a script', '<a class="next" href="javascript:alert(1)"></a>'],
    ['plain HTTP', `<a class="next" href="http://${SITE}/file"></a>`],
  ])('refuses %s', async (_name, html) => {
    await expect(throughSelector(html, 'href')(SITE)).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    expect(network.paths(SITE)).toEqual(['/']);
    expect(network.paths(OTHER)).toEqual([]);
  });
});

it('takes no value from a document that replaced the one of the last step', async () => {
  // The URL of the next document fits the last destination as well.
  network.routes.set(`${SITE}/`, reply(200, '<a id="go" href="/result/a">Go</a>'));
  network.routes.set(
    `${SITE}/result/a`,
    reply(200, `<script>setTimeout(() => { location.href = '/result/b'; }, 300)</script>`),
  );
  network.routes.set(`${SITE}/result/b`, reply(200, '<a class="next" href="/file">x</a>'));
  await expect(
    interact({
      host: SITE,
      path: '/',
      steps: [
        { click: '#go', destination: { host: SITE, pathPrefix: '/result' } },
        {
          navigate: { fromSelector: '.next', attribute: 'href' },
          destination: { host: SITE, pathPrefix: '/file' },
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'PARSE_FAILED' });
  expect(network.paths(SITE)).toEqual(['/', '/result/a', '/result/b']);
});

describe('the timeline of a session', () => {
  it('names the host that failed to answer, not the last one that did', async () => {
    network.routes.set(`${SITE}/`, reply(200, 'entry'));
    network.routes.set(`${CDN}/file`, (_request, response) => response.destroy());
    await expect(
      interact({
        host: SITE,
        path: '/',
        steps: [{ navigate: { host: CDN, path: '/file' }, destination: { host: CDN } }],
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(under.runtime.timeline('navigation')).toMatchObject([
      { step: 0, host: SITE, status: 200 },
      { step: 1, host: CDN, status: null },
    ]);
  });

  it('is not replaced by a call that never got to a page', async () => {
    const onSession = vi.fn();
    const renderer = createRenderer({
      pool: {
        withContext: () => Promise.reject(new Error('no browser')),
        close: () => Promise.resolve(),
      },
      dialer: createDialer(network.overrides.io),
      identity: createTlsIdentity(),
      blocker: { blocks: () => false },
      clock: systemClock,
      userAgent: 'test',
      ...{ maxResponseBytes: 1024, maxRequests: 10, maxBytes: 1024 },
    });
    await expect(
      renderer.interact(
        { host: SITE, path: '/', steps: [{ click: '#go', destination: { host: SITE } }] },
        {
          signal: new AbortController().signal,
          deadline: Date.now() + 1000,
          pace: () => Promise.resolve(),
          allowedHosts: [SITE],
          onBlocked: () => undefined,
          onSession,
        },
      ),
    ).rejects.toThrow('no browser');
    expect(onSession).not.toHaveBeenCalled();
  });
});

describe('the final document as data', () => {
  const final = (
    body: string,
    headers: Record<string, string>,
    result: InteractiveRequest['result'],
    status = 200,
  ) => {
    network.routes.set(`${SITE}/`, reply(200, '<a id="go" href="/result">Go</a>'));
    network.routes.set(`${SITE}/result`, reply(status, body, headers));
    return interact({
      host: SITE,
      path: '/',
      steps: [{ click: '#go', destination: { host: SITE, pathPrefix: '/result' } }],
      ...(result === undefined ? {} : { result }),
    });
  };

  it('is JSON or text only for those who ask', async () => {
    const body = '{"links":["<a&b>"]}';
    await expect(final(body, JSON_TYPE, { type: 'json' })).resolves.toEqual({
      status: 200,
      html: '',
      content: { type: 'json', value: { links: ['<a&b>'] } },
    });
    const page = await final(body, JSON_TYPE, undefined);
    expect(page).not.toHaveProperty('content');
    expect(page.html).toContain('&lt;a&amp;b&gt;');
    await expect(
      final('linha 1\n<b>2</b>', { 'content-type': 'text/plain; charset=utf-8' }, { type: 'text' }),
    ).resolves.toMatchObject({ html: '', content: { type: 'text', text: 'linha 1\n<b>2</b>' } });
  });

  it.each<[string, string, Record<string, string>, InteractiveRequest['result']]>([
    ['HTML instead of JSON', '{}', {}, { type: 'json' }],
    ['malformed JSON', '{"a":', JSON_TYPE, { type: 'json' }],
    ['a body over the limit asked for', '{"a":"bcd"}', JSON_TYPE, { type: 'json', maxBytes: 10 }],
    [
      'a body over the ceiling',
      JSON.stringify('a'.repeat(1024 * 1024)),
      JSON_TYPE,
      { type: 'json' },
    ],
  ])('stops at %s', async (_name, body, headers, result) => {
    await expect(final(body, headers, result)).rejects.toMatchObject({ code: 'PARSE_FAILED' });
  });

  it.each(['&', 'a'])(
    'has its own limit, not that of markup, for text of %s',
    async (character) => {
      const text = character.repeat(1024 * 1024);
      const page = await final(text, { 'content-type': 'text/plain' }, { type: 'text' });
      expect(page.content?.type === 'text' && page.content.text === text).toBe(true);
    },
  );

  it('never has the status of one document and the body of another', async () => {
    let answers = 0;
    network.routes.set(
      `${SITE}/`,
      reply(
        200,
        `<button id="go">Go</button><script>
          let opened;
          document.querySelector('#go').onclick = () => { opened = open('/result'); };
          addEventListener('pagehide', () => {
            opened.location.reload();
            const start = Date.now();
            while (Date.now() - start < 300);
          });
        </script>`,
      ),
    );
    network.routes.set(`${SITE}/result`, (request, response) => {
      answers += 1;
      const [status, body] = answers === 1 ? [200, 'first'] : [404, 'second'];
      reply(status, body, { 'content-type': 'text/plain' })(request, response);
    });
    const outcome = await interact({
      host: SITE,
      path: '/',
      steps: [{ click: '#go', popup: true, destination: { host: SITE, pathPrefix: '/result' } }],
      result: { type: 'text' },
    }).catch((error: unknown) => error);
    if (outcome instanceof Error) expect(outcome).toMatchObject({ code: 'PARSE_FAILED' });
    else expect(outcome).toMatchObject({ status: 200, content: { text: 'first' } });
    expect(answers).toBe(2);
  });

  it('is still a refusal if the source refuses', async () => {
    await expect(final('{}', JSON_TYPE, { type: 'json' }, 403)).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
  });
});
