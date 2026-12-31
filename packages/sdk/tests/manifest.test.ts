import { describe, expect, it } from 'vitest';
import packageJson from '../package.json' with { type: 'json' };
import {
  isExactHostname,
  isExactVersion,
  isSdkCompatible,
  providerManifestSchema,
  SDK_VERSION,
  type ProviderManifestInput,
} from '@trickstarr/sdk';
import { sampleManifestInput } from '../../../tests/support/sample-provider.js';

const parse = (overrides: Record<string, unknown>) =>
  providerManifestSchema.safeParse({ ...sampleManifestInput, ...overrides });

describe('SDK version', () => {
  it('matches the package version', () => {
    expect(SDK_VERSION).toBe(packageJson.version);
  });

  it.each([
    ['^0.5.0', true],
    ['~0.5', true],
    ['>=0.3.0 <0.6.0', true],
    ['>=0.3.0 <0.5.0', false],
    ['^0.4.0', false],
    ['^0.3.0', false],
    ['^0.2.0', false],
    ['^0.1.0', false],
    ['^0.6.0', false],
    ['^1.0.0', false],
    ['*', false],
    ['', false],
    ['>=0.5.0', false],
    ['latest', false],
  ])('range %j is compatible: %s', (range, expected) => {
    expect(isSdkCompatible(range)).toBe(expected);
  });

  it('accepts only exact versions', () => {
    expect(isExactVersion('1.2.3')).toBe(true);
    expect(isExactVersion('v1.2.3')).toBe(false);
    expect(isExactVersion('^1.2.3')).toBe(false);
  });
});

describe('allowed hosts', () => {
  it.each(['catalog.mock.example', 'cdn-1.files.example', 'a.xn--p1ai'])('accepts %s', (host) => {
    expect(isExactHostname(host)).toBe(true);
  });

  it.each([
    'localhost',
    'single',
    '*.example.com',
    'Example.com',
    '127.0.0.1',
    '169.254.169.254',
    '[::1]',
    'example.com:443',
    'https://example.com',
    'printer.local',
    'db.internal',
    'x.home.arpa',
    `${'a'.repeat(64)}.example`,
  ])('rejects %s', (host) => {
    expect(isExactHostname(host)).toBe(false);
  });
});

describe('provider manifest', () => {
  it('parses a valid manifest and survives a JSON round trip', () => {
    const manifest = providerManifestSchema.parse(sampleManifestInput);
    expect(providerManifestSchema.parse(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
    expect(Object.isFrozen(manifest)).toBe(true);
  });

  it('accepts local schema references and a deprecation notice', () => {
    const result = parse({
      configSchema: {
        type: 'object',
        properties: { a: { $ref: '#/$defs/a' } },
        $defs: { a: { type: 'string' } },
      },
      deprecation: { since: '2026-01-01', message: 'Use something else', replacementId: 'other' },
    });
    expect(result.success).toBe(true);
  });

  const invalid: [string, Partial<Record<keyof ProviderManifestInput | 'extra', unknown>>][] = [
    ['unknown key', { extra: true }],
    ['future manifest version', { manifestVersion: 2 }],
    ['bad ID', { id: 'Bad_ID' }],
    ['inexact version', { version: '1.x' }],
    ['unbounded SDK range', { sdk: '*' }],
    ['no category', { categories: [] }],
    ['unknown category', { categories: ['music'] }],
    ['duplicate category', { categories: ['movie', 'movie'] }],
    ['no host', { allowedHosts: [] }],
    ['wildcard host', { allowedHosts: ['*.example'] }],
    ['unbounded rate', { ratePolicy: { requestsPerSecond: 1e9, burst: 1, maxConcurrency: 1 } }],
    ['no maintainer', { maintainers: [] }],
    ['non-object config schema', { configSchema: { type: 'string' } }],
    ['missing config schema', { configSchema: undefined }],
    [
      'remote schema reference',
      { configSchema: { type: 'object', allOf: [{ $ref: 'https://evil.example/s.json' }] } },
    ],
    ['non-JSON schema', { configSchema: { type: 'object', check: () => true } }],
  ];

  it.each(invalid)('rejects %s', (_name, overrides) => {
    expect(parse(overrides).success).toBe(false);
  });
});

describe('manifest session hops and subresources', () => {
  const interactive = {
    capabilities: {
      ...sampleManifestInput.capabilities,
      transports: ['browser-session'],
    },
    allowedHosts: ['site.fixture.example', 'cdn.fixture.example'],
  };
  const sessionParse = (overrides: Record<string, unknown>) =>
    providerManifestSchema.safeParse({ ...sampleManifestInput, ...interactive, ...overrides });

  const redirectHops = [
    {
      source: 'site.fixture.example',
      via: 'jump.fixture.example',
      destination: 'cdn.fixture.example',
    },
    {
      source: 'site.fixture.example',
      via: 'site.fixture.example',
      destination: 'cdn.fixture.example',
      pathPrefix: '/go',
    },
  ];
  const browserScripts = [
    { pageHost: 'site.fixture.example', host: 'assets.fixture.example', path: '/js/app.js' },
  ];
  const adHosts = [{ pageHost: 'site.fixture.example', suffix: 'ads.fixture.example' }];

  it('accepts distinct redirect hops, scripts and ad hosts together on browser-session', () => {
    const result = sessionParse({ redirectHops, browserScripts, adHosts });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.redirectHops).toHaveLength(2);
      expect(Object.isFrozen(result.data.redirectHops)).toBe(true);
    }
    expect(
      sessionParse({
        redirectHops: [redirectHops[1], { ...redirectHops[1], pathPrefix: '/other' }],
      }).success,
    ).toBe(true);
  });

  it('takes an ad host exactly or by suffix, and never both', () => {
    const pageHost = 'site.fixture.example';
    const ads = (...entries: object[]) =>
      sessionParse({ adHosts: entries.map((entry) => ({ pageHost, ...entry })) }).success;
    expect(ads({ host: 'ads.example' }, { suffix: 'ads.example' })).toBe(true);
    // Covers no host below it, so it may be the parent of a declared one.
    expect(ads({ host: 'fixture.example' })).toBe(true);
    expect(ads({ host: 'cdn.fixture.example' })).toBe(false);
    expect(ads({ host: 'ads.example' }, { host: 'ads.example' })).toBe(false);
    expect(ads({ host: 'ads.example', suffix: 'ads.example' })).toBe(false);
    expect(ads({})).toBe(false);
    for (const host of [
      '*.ads.example',
      '.ads.example',
      'ADS.example',
      'ads.example:443',
      '10.0.0.1',
    ]) {
      expect(ads({ host })).toBe(false);
      expect(ads({ suffix: host })).toBe(false);
    }
    expect(
      sessionParse({ adHosts: [{ pageHost: 'x.example', host: 'ads.example' }] }).success,
    ).toBe(false);
  });

  it('requires browser-session for every new manifest field', () => {
    for (const overrides of [{ redirectHops }, { browserScripts }, { adHosts }]) {
      expect(
        providerManifestSchema.safeParse({ ...sampleManifestInput, ...overrides }).success,
      ).toBe(false);
    }
  });

  it.each([
    ['empty redirectHops', { redirectHops: [] }],
    [
      'too many redirectHops',
      {
        redirectHops: Array.from({ length: 9 }, (_, i) => ({
          ...redirectHops[0],
          pathPrefix: `/p${String(i)}`,
        })),
      },
    ],
    ['duplicate redirectHops', { redirectHops: [redirectHops[0], redirectHops[0]] }],
    [
      'undeclared hop source',
      { redirectHops: [{ ...redirectHops[0], source: 'other.fixture.example' }] },
    ],
    [
      'undeclared hop destination',
      { redirectHops: [{ ...redirectHops[0], destination: 'other.fixture.example' }] },
    ],
    [
      'allowed via host without pathPrefix',
      { redirectHops: [{ ...redirectHops[0], via: 'cdn.fixture.example' }] },
    ],
    [
      'other allowed via host even with pathPrefix',
      { redirectHops: [{ ...redirectHops[0], via: 'cdn.fixture.example', pathPrefix: '/go' }] },
    ],
    [
      'root hop pathPrefix',
      { redirectHops: [{ ...redirectHops[0], via: 'site.fixture.example', pathPrefix: '/' }] },
    ],
    ['duplicate browserScripts', { browserScripts: [browserScripts[0], browserScripts[0]] }],
    [
      'script on a declared host',
      { browserScripts: [{ ...browserScripts[0], host: 'cdn.fixture.example' }] },
    ],
    [
      'script page not declared',
      { browserScripts: [{ ...browserScripts[0], pageHost: 'cdn2.fixture.example' }] },
    ],
    [
      'script path with query',
      { browserScripts: [{ ...browserScripts[0], path: '/js/app.js?v=1' }] },
    ],
    ['script path not js', { browserScripts: [{ ...browserScripts[0], path: '/js/app.css' }] }],
    ['duplicate adHosts', { adHosts: [adHosts[0], adHosts[0]] }],
    [
      'ad suffix covering an allowed host',
      { adHosts: [{ ...adHosts[0], suffix: 'fixture.example' }] },
    ],
    [
      'ad suffix equal to allowed host',
      { adHosts: [{ ...adHosts[0], suffix: 'cdn.fixture.example' }] },
    ],
    [
      'ad pageHost not declared',
      { adHosts: [{ ...adHosts[0], pageHost: 'cdn2.fixture.example' }] },
    ],
  ])('rejects invalid session declarations: %s', (_name, overrides) => {
    expect(sessionParse(overrides).success).toBe(false);
  });
});
