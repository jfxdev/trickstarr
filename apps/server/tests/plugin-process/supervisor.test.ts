import { createFakeLogger } from '@trickstarr/provider-testing';
import type { ProviderContext } from '@trickstarr/sdk';
import { describe, expect, it, vi } from 'vitest';
import { createFrameReader, encodeFrame } from '../../src/infrastructure/plugin-process/frames.js';
import { PROCESS_LIMITS } from '../../src/infrastructure/plugin-process/limits.js';
import { supervisePlugin } from '../../src/infrastructure/plugin-process/plugin-process.js';
import { fakeProcess, type FakeProcess } from '../support/plugin-process.js';

const context = (overrides: object = {}): ProviderContext =>
  ({
    config: {},
    signal: new AbortController().signal,
    deadline: 6000,
    clock: { now: () => 1000 },
    logger: createFakeLogger(),
    scraper: { fetch: vi.fn(() => Promise.resolve('fetched')), render: vi.fn() },
    ...overrides,
  }) as unknown as ProviderContext;

type Loaded = Record<'search' | 'resolve' | 'health', (...args: unknown[]) => Promise<unknown>>;

interface Options {
  readonly delays?: readonly number[];
  readonly windowMs?: number;
  readonly complete?: (start: number) => boolean;
  readonly works?: (start: number) => boolean;
  readonly reload?: () => Promise<Uint8Array>;
}

/** Processes that answer every call with the number of their start, unless the test says otherwise. */
function supervised({
  delays = [1, 1],
  windowMs = 60_000,
  complete = () => true,
  works = () => true,
  reload = () => Promise.resolve(Buffer.from('again')),
}: Options = {}) {
  const processes: FakeProcess[] = [];
  const logger = createFakeLogger();
  const received: string[] = [];
  const plugin = supervisePlugin({
    id: 'sample',
    artifact: Buffer.from('first'),
    reload,
    logger,
    limits: { ...PROCESS_LIMITS, restartDelaysMs: delays, restartWindowMs: windowMs },
    spawner: () => {
      const process = fakeProcess();
      const start = processes.push(process);
      const say = (message: object) => process.far.write(encodeFrame(message));
      process.far.on(
        'data',
        createFrameReader(PROCESS_LIMITS.unreadBytes, ({ message, bytes }) => {
          const { type, call, operation, offers } = message as Record<string, unknown>;
          if (type === 'init') {
            received.push(Buffer.from(bytes).toString());
            if (works(start))
              say({ type: 'ready', complete: complete(start), manifest: { start } });
            else say({ type: 'failed', name: 'TypeError', stack: [] });
          }
          if (type === 'call') {
            say({ type: 'result', call, result: { value: { start, operation, offers } } });
          }
        }),
      );
      return process;
    },
  });
  return { plugin, processes, logger, received };
}
const ends = async (processes: FakeProcess[], count: number) => {
  await vi.waitFor(() => {
    expect(processes).toHaveLength(count);
  });
};

describe('a plugin under supervision', () => {
  it('looks like a provider', async () => {
    const { plugin, received } = supervised();
    const provider = (await plugin.load()) as Loaded & { manifest: unknown };
    expect(provider.manifest).toEqual({ start: 1 });
    await expect(provider.search({}, context())).resolves.toMatchObject({
      operation: 'search',
      offers: ['scraper.fetch', 'scraper.render'],
    });
    const cache = { get: vi.fn(), set: vi.fn(), delete: vi.fn() };
    await expect(provider.resolve('ref', context({ cache }))).resolves.toMatchObject({
      operation: 'resolve',
      offers: ['scraper.fetch', 'scraper.render', 'cache.get', 'cache.set', 'cache.delete'],
    });
    await expect(provider.health(context())).resolves.toMatchObject({ operation: 'health' });
    expect(plugin.status()).toEqual({ up: true, restarts: 0, residentBytes: null });
    expect(received).toEqual(['first']);
    await expect(plugin.load()).rejects.toThrow('cannot be loaded');
    await plugin.close();
    expect(plugin.status()).toMatchObject({ up: false });
  });

  it('that lacks methods is passed on as it is, for the registry to refuse', async () => {
    const { plugin } = supervised({ complete: () => false });
    await expect(plugin.load()).resolves.toEqual({ manifest: { start: 1 } });
    await plugin.close();
  });

  it('is started again from verified files, and refuses calls meanwhile', async () => {
    let find: (files: Uint8Array) => void = () => undefined;
    const files = new Promise<Uint8Array>((resolve) => {
      find = resolve;
    });
    const { plugin, processes, received, logger } = supervised({ reload: () => files });
    const provider = (await plugin.load()) as Loaded;
    processes[0]?.exit(1);
    await vi.waitFor(() => {
      expect(plugin.status().up).toBe(false);
    });
    await expect(provider.health(context())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    find(Buffer.from('again'));
    await ends(processes, 2);
    await vi.waitFor(() => {
      expect(plugin.status()).toMatchObject({ up: true, restarts: 1 });
    });
    await expect(provider.health(context())).resolves.toMatchObject({ start: 2 });
    expect(received).toEqual(['first', 'again']);
    expect(logger.entries.map(({ message }) => message)).toEqual([
      'plugin process has ended and will be started again',
      'plugin process has been started again',
    ]);
    await plugin.close();
  });

  it('is given up after too many failures, once and visibly', async () => {
    const { plugin, processes, logger } = supervised({ works: (start) => start === 1 });
    await plugin.load();
    processes[0]?.exit(1);
    await expect(plugin.failed).resolves.toBe('IMPORT_FAILED');
    // The first start and one for each delay.
    expect(processes).toHaveLength(3);
    expect(logger.entries.at(-1)).toMatchObject({ level: 'error' });
    expect(plugin.status()).toMatchObject({ up: false, restarts: 2 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(processes).toHaveLength(3);
  });

  it('is given another chance if the last failure was long ago', async () => {
    const { plugin, processes } = supervised({ delays: [1], windowMs: 20 });
    await plugin.load();
    for (let start = 1; start <= 3; start += 1) {
      await vi.waitFor(() => {
        expect(plugin.status().up).toBe(true);
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      processes[start - 1]?.exit(1);
      await ends(processes, start + 1);
    }
    await plugin.close();
  });

  it.each([
    [
      'its files have changed',
      { reload: vi.fn(() => Promise.reject(new Error('changed'))) },
      'FILES_INVALID',
    ],
    ['it is another plugin now', { complete: (start: number) => start === 1 }, 'CRASHED'],
  ])('is given up if %s', async (_name, options, code) => {
    const { plugin, processes } = supervised(options);
    await plugin.load();
    processes[0]?.exit(1);
    await expect(plugin.failed).resolves.toBe(code);
  });

  it('is not started again once it is closed', async () => {
    const reload = vi.fn(() => Promise.resolve(Buffer.from('again')));
    const { plugin, processes } = supervised({ delays: [250], reload });
    await plugin.load();
    processes[0]?.exit(1);
    await vi.waitFor(
      () => {
        expect(plugin.status().up).toBe(false);
      },
      { interval: 1 },
    );
    await plugin.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(reload).not.toHaveBeenCalled();
    expect(processes).toHaveLength(1);
    await expect(plugin.load()).rejects.toThrow('cannot be loaded');
  });

  it('is not started if it is closed while its files are read', async () => {
    let read: (bytes: Uint8Array) => void = () => undefined;
    const reload = vi.fn(() => new Promise<Uint8Array>((resolve) => (read = resolve)));
    const { plugin, processes } = supervised({ reload });
    await plugin.load();
    processes[0]?.exit(1);
    await vi.waitFor(() => {
      expect(reload).toHaveBeenCalled();
    });
    await plugin.close();
    read(Buffer.from('late'));
    await Promise.resolve();
    expect(processes).toHaveLength(1);
  });
});
