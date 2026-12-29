import { createFakeLogger } from '@trickstarr/provider-testing';
import type { Provider } from '@trickstarr/sdk';
import {
  ajvConfigValidator,
  registerProviders,
  staticProviderLoader,
  type ProviderCandidate,
  type ProviderSettings,
} from '@trickstarr/server';
import { describe, expect, it, vi } from 'vitest';
import {
  sampleManifest,
  sampleManifestInput,
  sampleProvider,
} from '../../../tests/support/sample-provider.js';

const candidate = (
  manifest: unknown,
  load: () => Promise<unknown> = () => Promise.resolve(sampleProvider()),
): ProviderCandidate => ({ origin: 'test', manifest, load });

function register(
  candidates: readonly ProviderCandidate[],
  settings: Record<string, ProviderSettings> = { sample: { enabled: true } },
  logger = createFakeLogger(),
) {
  return registerProviders({
    loader: { discover: () => Promise.resolve(candidates) },
    settings,
    validator: ajvConfigValidator,
    logger,
  });
}

describe('a registry that goes on without what fails', () => {
  const tolerant = (candidates: readonly ProviderCandidate[]) =>
    registerProviders({
      loader: { discover: () => Promise.resolve(candidates) },
      settings: Object.fromEntries(
        candidates.map(({ manifest }) => [(manifest as { id: string }).id, { enabled: true }]),
      ),
      validator: ajvConfigValidator,
      logger: createFakeLogger(),
      tolerateFailures: true,
    });
  const input = (overrides: object) => ({ ...sampleManifestInput, ...overrides });

  it('lists a provider for another SDK without loading it', async () => {
    const load = vi.fn(() => Promise.resolve(sampleProvider()));
    const { registry, executables, failed } = await tolerant([
      candidate(input({ id: 'former', sdk: '^0.2.0' }), load),
      candidate(sampleManifest()),
    ]);
    expect(load).not.toHaveBeenCalled();
    expect([...failed]).toEqual([['former', 'SDK_INCOMPATIBLE']]);
    expect(registry.list().map(({ manifest, enabled }) => [manifest.id, enabled])).toEqual([
      ['sample', true],
      ['former', true],
    ]);
    expect(executables.get('former')).toBeUndefined();
    expect(executables.get('sample')).toBeDefined();
  });

  it('does not check the settings for a provider of another SDK, which never runs', async () => {
    const load = vi.fn(() => Promise.resolve(sampleProvider()));
    const configSchema = { type: 'object', required: ['key'] };
    const { failed } = await tolerant([candidate(input({ sdk: '^0.2.0', configSchema }), load)]);
    expect(load).not.toHaveBeenCalled();
    expect([...failed]).toEqual([['sample', 'SDK_INCOMPATIBLE']]);
  });

  it('names one whose manifest follows the rules of a later SDK, but cannot list it', async () => {
    const load = vi.fn(() => Promise.resolve(sampleProvider()));
    const { registry, failed } = await tolerant([
      candidate(input({ sdk: '^9.0.0', unknown: true }), load),
    ]);
    expect(load).not.toHaveBeenCalled();
    expect([...failed]).toEqual([['sample', 'SDK_INCOMPATIBLE']]);
    expect(registry.list()).toEqual([]);
  });

  it.each([
    ['a wrong manifest for this SDK', input({ unknown: true })],
    ['a range that is none', input({ sdk: 'latest', unknown: true })],
    ['a wrong configuration', input({ configSchema: { type: 'object', required: ['key'] } })],
  ])('still refuses %s', async (_name, manifest) => {
    await expect(tolerant([candidate(manifest)])).rejects.toMatchObject({
      code: 'PROVIDERS_INVALID',
    });
  });
});

describe('provider registry', () => {
  it('registers enabled and disabled providers', async () => {
    const { registry, executables } = await registerProviders({
      loader: staticProviderLoader([sampleProvider()]),
      settings: {},
      validator: ajvConfigValidator,
      logger: createFakeLogger(),
    });

    expect(registry.list()).toMatchObject([{ enabled: false, manifest: { id: 'sample' } }]);
    for (const id of ['sample', 'nope', '__proto__']) expect(executables.get(id)).toBeUndefined();
  });

  it('returns enabled providers with frozen configuration', async () => {
    const { registry, executables } = await register([candidate(sampleManifest())]);
    const [entry] = registry.list();

    expect(entry).toEqual({ enabled: true, manifest: sampleManifest(), config: {} });
    expect(Object.isFrozen(entry?.enabled === true && entry.config)).toBe(true);
    expect(executables.get('sample')).toMatchObject({
      config: {},
      provider: { manifest: sampleManifest() },
    });
  });

  it('describes providers without any code, so that nobody can call them past the executor', async () => {
    const { registry } = await register([candidate(sampleManifest())]);
    // Copying fails on anything that is not plain data, such as a function.
    expect(structuredClone(registry.list())).toEqual(registry.list());
    expect(Object.keys(registry)).toEqual(['list']);
    expect(Object.isFrozen(registry.list()) && Object.isFrozen(registry.list()[0])).toBe(true);
  });

  it('never loads a disabled provider', async () => {
    const load = vi.fn(() => Promise.resolve(sampleProvider()));
    await register([candidate(sampleManifest(), load)], { sample: { enabled: false } });
    expect(load).not.toHaveBeenCalled();
  });

  it.each<[string, unknown[], Record<string, ProviderSettings>, string]>([
    ['an invalid manifest', [{ ...sampleManifestInput, id: 'Bad' }], {}, 'invalid manifest'],
    ['an incompatible SDK', [{ ...sampleManifestInput, sdk: '^9.0.0' }], {}, 'requires SDK'],
    ['duplicate IDs', [sampleManifestInput, sampleManifestInput], {}, 'duplicate provider ID'],
    ['an unknown provider', [], { ghost: { enabled: true } }, 'no such provider'],
    [
      'invalid configuration',
      [sampleManifestInput],
      { sample: { enabled: true, config: { surprise: 1 } } },
      'invalid configuration',
    ],
  ])('rejects %s before executing provider code', async (_name, manifests, settings, message) => {
    const load = vi.fn(() => Promise.resolve(sampleProvider()));
    const candidates = manifests.map((manifest) => candidate(manifest, load));

    await expect(register(candidates, settings)).rejects.toMatchObject({
      code: 'PROVIDERS_INVALID',
      message: expect.stringContaining(message) as string,
    });
    expect(load).not.toHaveBeenCalled();
  });

  it('does not also report an incompatible provider as unknown', async () => {
    const incompatible = candidate({ ...sampleManifestInput, sdk: '^9.0.0' });
    await expect(register([incompatible])).rejects.toMatchObject({
      issues: [expect.stringContaining('requires SDK')],
    });
  });

  it('reports every problem at once', async () => {
    await expect(register([candidate({})], { ghost: { enabled: true } })).rejects.toMatchObject({
      issues: [expect.anything(), expect.anything()],
    });
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ['fails to load', () => Promise.reject(new SyntaxError('secret detail')), 'failed to load'],
    ['is not an object', () => Promise.resolve(null), 'does not implement'],
    [
      'lacks a method',
      () => Promise.resolve({ ...sampleProvider(), health: undefined }),
      'does not implement',
    ],
    [
      'declares another manifest',
      () =>
        Promise.resolve({ ...sampleProvider(), manifest: sampleManifest({ version: '2.0.0' }) }),
      'differs from the declared manifest',
    ],
    [
      'has an invalid manifest after loading',
      () => Promise.resolve({ ...sampleProvider(), manifest: {} }),
      'differs from the declared manifest',
    ],
  ])('rejects a module that %s', async (_name, load, message) => {
    await expect(register([candidate(sampleManifest(), load)])).rejects.toThrow(message);
  });

  it('warns about deprecated providers', async () => {
    const manifest = sampleManifest({
      deprecation: { since: '2026-01-01', message: 'old' },
    });
    const logger = createFakeLogger();
    const provider: Provider = { ...sampleProvider(), manifest };
    await register(
      [candidate(manifest, () => Promise.resolve(provider))],
      { sample: { enabled: true } },
      logger,
    );
    expect(logger.entries).toMatchObject([{ level: 'warn', fields: { providerId: 'sample' } }]);
  });
});
