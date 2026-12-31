import {
  interactiveRequestSchema,
  MAX_BROWSER_JSON_PATH_DEPTH,
  MAX_BROWSER_RESULT_BYTES,
  MAX_BROWSER_SESSION_STEPS,
  MAX_BROWSER_STEP_DELAY_MS,
  MAX_BROWSER_STEP_INDEX,
  MAX_SCRAPER_BODY_BYTES,
  providerManifestSchema,
  readBrowserContent,
  renderRequestSchema,
  scraperRequestSchema,
} from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import { sampleManifestInput } from '../../../tests/support/sample-provider.js';

const target = { host: 'files.sample.example', path: '/search' };
const request = (extra: Record<string, unknown>) =>
  scraperRequestSchema.safeParse({ ...target, ...extra });

describe('scraper requests', () => {
  it.each([
    {},
    { method: 'GET', headers: { accept: 'text/html', 'accept-language': 'pt-BR' } },
    { method: 'POST' },
    { method: 'POST', body: { type: 'form', fields: { q: 'ação' } } },
    { method: 'POST', body: { type: 'json', value: [1, null, { a: true }] } },
    { headers: { 'x-requested-with': 'XMLHttpRequest' } },
  ])('accepts %j', (extra) => {
    expect(request(extra).success).toBe(true);
  });

  it.each([
    { method: 'PUT' },
    { method: 'post' },
    { body: { type: 'form', fields: {} } },
    { method: 'GET', body: { type: 'json', value: 1 } },
    { method: 'POST', body: { type: 'text', value: 'x' } },
    { method: 'POST', body: { type: 'form', fields: { q: 1 } } },
    { method: 'POST', body: { type: 'json', value: { constructor: 1 } } },
    { method: 'POST', body: { type: 'json', value: 'x'.repeat(MAX_SCRAPER_BODY_BYTES) } },
    {
      method: 'POST',
      body: {
        type: 'form',
        fields: Object.fromEntries([1, 2, 3].map((n) => [`f${String(n)}`, 'é'.repeat(5000)])),
      },
    },
    { headers: { Accept: 'text/html' } },
    { headers: { 'user-agent': 'x' } },
    { headers: { cookie: 'a=b' } },
    { headers: { authorization: 'Bearer x' } },
    { headers: { accept: 'a\nb' } },
    { headers: { accept: '' } },
    { headers: { accept: 'x'.repeat(513) } },
    { url: 'https://evil.example/' },
    { waitForSelector: 'a' },
  ])('rejects %#', (extra) => {
    expect(request(extra).success).toBe(false);
  });

  it('keeps a page load to a plain GET with a CSS selector', () => {
    const render = (extra: Record<string, unknown>) =>
      renderRequestSchema.safeParse({ ...target, ...extra }).success;
    expect(render({ waitForSelector: 'a[title="Próximo"] > .x' })).toBe(true);
    expect(render({ waitForSelector: 'css=a >> text=b' })).toBe(false);
    expect(render({ waitForSelector: 'a\u0000' })).toBe(false);
    expect(render({ waitForSelector: '   ' })).toBe(false);
    expect(render({ waitForSelector: '' })).toBe(false);
    expect(render({ method: 'POST' })).toBe(false);
    expect(render({ headers: {} })).toBe(false);
  });

  it('validates bounded interactive browser session requests', () => {
    const step = {
      click: 'button#next',
      destination: { host: target.host, pathPrefix: '/next', waitForSelector: '.done' },
    };
    const parse = (extra: Record<string, unknown>) =>
      interactiveRequestSchema.safeParse({ ...target, steps: [step], ...extra }).success;

    expect(parse({})).toBe(true);
    expect(
      parse({
        steps: [
          {
            ...step,
            minDelayMs: MAX_BROWSER_STEP_DELAY_MS,
            index: MAX_BROWSER_STEP_INDEX,
            popup: true,
          },
        ],
      }),
    ).toBe(true);
    expect(parse({ steps: Array.from({ length: MAX_BROWSER_SESSION_STEPS }, () => step) })).toBe(
      true,
    );

    expect(parse({ steps: [] })).toBe(false);
    expect(
      parse({ steps: Array.from({ length: MAX_BROWSER_SESSION_STEPS + 1 }, () => step) }),
    ).toBe(false);
    expect(parse({ steps: [{ ...step, click: '#a >> text=b' }] })).toBe(false);
    expect(parse({ steps: [{ ...step, click: '   ' }] })).toBe(false);
    expect(parse({ steps: [{ ...step, minDelayMs: -1 }] })).toBe(false);
    expect(parse({ steps: [{ ...step, minDelayMs: MAX_BROWSER_STEP_DELAY_MS + 1 }] })).toBe(false);
    expect(parse({ steps: [{ ...step, minDelayMs: 1.5 }] })).toBe(false);
    expect(parse({ steps: [{ ...step, index: -1 }] })).toBe(false);
    expect(parse({ steps: [{ ...step, index: MAX_BROWSER_STEP_INDEX + 1 }] })).toBe(false);
    expect(parse({ steps: [{ ...step, destination: { host: 'http://bad.example' } }] })).toBe(
      false,
    );
    expect(
      parse({ steps: [{ ...step, destination: { host: target.host, pathPrefix: '//other' } }] }),
    ).toBe(false);
    expect(
      parse({ steps: [{ ...step, destination: { host: target.host, pathPrefix: '/a?b=1' } }] }),
    ).toBe(false);
    expect(parse({ steps: [{ ...step, unexpected: true }] })).toBe(false);
    expect(parse({ method: 'POST' })).toBe(false);
  });
});

describe('values and results of a session', () => {
  const host = 'files.sample.example';
  const navigate = (value: unknown) =>
    interactiveRequestSchema.safeParse({
      ...{ host, path: '/start' },
      steps: [{ navigate: value, destination: { host } }],
    }).success;
  const query = (value: unknown) => navigate({ host, path: '/api', query: { value } });

  it.each([
    [['data', 'items', 0, 'signed url'], true],
    [['data.url'], true],
    [Array.from({ length: MAX_BROWSER_JSON_PATH_DEPTH }, () => 'a'), true],
    [Array.from({ length: MAX_BROWSER_JSON_PATH_DEPTH + 1 }, () => 'a'), false],
    [[], false],
    [[''], false],
    [['a\n'], false],
    [['a'.repeat(101)], false],
    [[-1], false],
    [[1.5], false],
    [[1000], false],
    [['data', '__proto__'], false],
    [['constructor', 'name'], false],
    [['prototype'], false],
    ['data.url', false],
  ])('accepts the JSON path %j: %s', (path, expected) => {
    expect(navigate({ fromJson: { path } })).toBe(expected);
    expect(query({ fromJson: { path } })).toBe(expected);
  });

  it('keeps a string as one literal key, but none of a prototype', () => {
    expect(navigate({ fromJson: 'data.url' })).toBe(true);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(navigate({ fromJson: key })).toBe(false);
    }
  });

  it.each([
    ['href', true],
    ['content', true],
    ['data-signed-url', true],
    ['data-', false],
    ['onclick', false],
    ['innerHTML', false],
    ['src', false],
    [undefined, false],
  ])('reads the attribute %s: %s', (attribute, expected) => {
    expect(navigate({ fromSelector: 'a.next', attribute })).toBe(expected);
    expect(query({ fromSelector: 'a.next', attribute })).toBe(expected);
  });

  it('takes one CSS selector and nothing else', () => {
    for (const fromSelector of ['a >> b', ' ', 'a\n', 'a'.repeat(501)]) {
      expect(navigate({ fromSelector, attribute: 'href' })).toBe(false);
    }
    expect(navigate({ fromSelector: 'a', attribute: 'href', script: 'x' })).toBe(false);
    expect(navigate({ fromSelector: 'a', attribute: 'href', fromJson: 'url' })).toBe(false);
  });

  it('bounds the result', () => {
    const result = (value: unknown) =>
      interactiveRequestSchema.safeParse({
        ...{ host, path: '/start', result: value },
        steps: [{ click: '#a', destination: { host } }],
      }).success;
    expect(result(undefined)).toBe(true);
    expect(result({ type: 'json' })).toBe(true);
    expect(result({ type: 'text', maxBytes: MAX_BROWSER_RESULT_BYTES })).toBe(true);
    expect(result({ type: 'text', maxBytes: MAX_BROWSER_RESULT_BYTES + 1 })).toBe(false);
    expect(result({ type: 'text', maxBytes: 0 })).toBe(false);
    expect(result({ type: 'html' })).toBe(false);
  });

  const bytes = (text: string) => new TextEncoder().encode(text);

  it.each([
    ['application/json', '[{"a":1}]', { type: 'json', value: [{ a: 1 }] }],
    ['Application/Problem+JSON; charset=utf-8', '"x"', { type: 'json', value: 'x' }],
    ['text/plain; charset=utf-8', ' olá\n', { type: 'text', text: ' olá\n' }],
  ] as const)('reads %s', (contentType, body, expected) => {
    expect(readBrowserContent({ type: expected.type }, contentType, bytes(body))).toEqual(expected);
  });

  it.each([
    ['another type', 'json', 'text/html', '{}'],
    ['a type that only looks alike', 'json', 'application/jsonp', '{}'],
    ['a type in a parameter', 'json', 'text/html; x=application/json', '{}'],
    ['JSON that was asked for as text', 'text', 'application/json', '{}'],
    ['no type', 'text', undefined, 'x'],
    ['malformed JSON', 'json', 'application/json', '{'],
    ['a prototype key', 'json', 'application/json', '{"__proto__":{}}'],
    ['deep JSON', 'json', 'application/json', `${'['.repeat(13)}${']'.repeat(13)}`],
    ['too much', 'text', 'text/plain', 'x'.repeat(21)],
  ] as const)('refuses %s', (_name, type, contentType, body) => {
    expect(() =>
      readBrowserContent(
        { type, maxBytes: 20 + (type === 'json' ? 20 : 0) },
        contentType,
        bytes(body),
      ),
    ).toThrow(expect.objectContaining({ code: 'PARSE_FAILED' }) as Error);
  });

  it('refuses text that is not UTF-8', () => {
    expect(() =>
      readBrowserContent({ type: 'text' }, 'text/plain', Uint8Array.of(0xff, 0xfe)),
    ).toThrow('malformed');
  });
});

describe('declared transports', () => {
  it('accepts browser-session without duplicates', () => {
    const transports = (list: string[]) =>
      providerManifestSchema.safeParse({
        ...sampleManifestInput,
        capabilities: { ...sampleManifestInput.capabilities, transports: list },
      }).success;
    expect(transports(['http', 'browser', 'browser-session'])).toBe(true);
    expect(transports(['browser-session'])).toBe(true);
    expect(transports(['browser-session', 'browser-session'])).toBe(false);
    expect(transports(['websocket'])).toBe(false);
  });
});

describe('declared methods', () => {
  const methods = (httpMethods?: string[]) =>
    providerManifestSchema.safeParse({
      ...sampleManifestInput,
      capabilities: {
        ...sampleManifestInput.capabilities,
        ...(httpMethods === undefined ? {} : { httpMethods }),
      },
    });

  it('are GET only unless the manifest says otherwise', () => {
    expect(methods().data?.capabilities.httpMethods).toEqual(['GET']);
    expect(methods(['GET', 'POST']).success).toBe(true);
    expect(methods([]).success).toBe(false);
    expect(methods(['DELETE']).success).toBe(false);
    expect(methods(['GET', 'GET']).success).toBe(false);
  });
});

describe('interactive session navigation and intermediate links', () => {
  const target = { host: 'files.sample.example', path: '/start' };
  const navigateStep = {
    navigate: {
      host: target.host,
      path: '/api/end',
      query: {
        code: { fromJson: 'code' },
        p: { fromUrl: 'pathname' },
        fixed: 'value',
      },
    },
    destination: { host: target.host, pathPrefix: '/api/end' },
  };
  const parse = (steps: unknown[]) =>
    interactiveRequestSchema.safeParse({ ...target, steps }).success;

  it('accepts navigate steps from URLs or JSON and rejects click-only combinations', () => {
    expect(parse([navigateStep])).toBe(true);
    expect(parse([{ navigate: { fromJson: 'url' }, destination: { host: target.host } }])).toBe(
      true,
    );
    expect(parse([{ ...navigateStep, minDelayMs: 100 }])).toBe(true);

    expect(parse([{}])).toBe(false);
    expect(parse([{ ...navigateStep, click: '#next' }])).toBe(false);
    expect(parse([{ ...navigateStep, index: 0 }])).toBe(false);
    expect(parse([{ ...navigateStep, popup: true }])).toBe(false);
    expect(
      parse([
        {
          ...navigateStep,
          via: { on: { host: target.host }, click: '#next' },
        },
      ]),
    ).toBe(false);
    expect(
      parse([
        {
          ...navigateStep,
          navigate: { fromJson: 'bad key!' },
        },
      ]),
    ).toBe(false);
    expect(
      parse([
        {
          ...navigateStep,
          navigate: { fromJson: 'a'.repeat(101) },
        },
      ]),
    ).toBe(false);
    expect(
      parse([
        {
          ...navigateStep,
          navigate: {
            host: target.host,
            path: '/api/end',
            query: { code: { fromUrl: 'href' } },
          },
        },
      ]),
    ).toBe(false);
  });

  it('accepts bounded via blocks and scoped redirect prefixes only', () => {
    const base = {
      click: '#start',
      destination: { host: target.host, pathPrefix: '/offer' },
    };
    const withVia = (via: unknown) => parse([{ ...base, via }]);
    expect(withVia({ on: { host: target.host, pathPrefix: '/jump' }, click: '#continue' })).toBe(
      true,
    );
    expect(
      withVia({
        on: { host: target.host, pathPrefix: '/jump' },
        click: '#continue',
        redirect: { host: 'jump.example', anchor: 'main > a', pathPrefix: '/go' },
      }),
    ).toBe(true);

    for (const pathPrefix of ['/', '/go/', '/go?x=1', 'go', '/a b', '/a/../b']) {
      expect(
        withVia({
          on: { host: target.host, pathPrefix: '/jump' },
          click: '#continue',
          redirect: { host: 'jump.example', anchor: 'main > a', pathPrefix },
        }),
      ).toBe(false);
    }
    expect(withVia({ on: { host: target.host }, click: 'a >> b' })).toBe(false);
  });
});
