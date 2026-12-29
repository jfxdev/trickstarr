import { EventEmitter } from 'node:events';
import type { ProviderContext } from '@trickstarr/sdk';
import { createFakeLogger } from '@trickstarr/provider-testing';
import { ProviderError } from '@trickstarr/sdk';
import { describe, expect, it, vi } from 'vitest';
import { runChild } from '../../src/infrastructure/plugin-process/child.js';
import { connect } from '../../src/infrastructure/plugin-process/connection.js';
import { PROCESS_LIMITS } from '../../src/infrastructure/plugin-process/limits.js';
import { callContext, fakeProcess } from '../support/plugin-process.js';

// Both ends in this process, connected as in reality. `tests/integration/plugin-processes.test.ts` has real processes.

type Behavior = Record<string, unknown>;
const shared = globalThis as { childBehavior?: Record<string, Behavior> };
let last = 0;

/** What the module exports is an object of the test, which a module of its own cannot be given otherwise. */
async function run(behavior: Behavior) {
  const key = String(++last);
  (shared.childBehavior ??= {})[key] = behavior;
  return start(`export default globalThis.childBehavior[${JSON.stringify(key)}];`);
}
async function start(code: string) {
  const process = fakeProcess();
  const events = new EventEmitter();
  const exit = vi.fn();
  runChild({ socket: process.far, exit, process: events as unknown as NodeJS.Process });
  const logger = createFakeLogger();
  const connection = connect({ process, logger, limits: PROCESS_LIMITS });
  const ready = await connection.load('sample', Buffer.from(code));
  return { connection, ready, events, exit, logger, process };
}
const methods = { search: vi.fn(), resolve: vi.fn(), health: vi.fn() };

describe('the end of the plugin', () => {
  it('reports what it has loaded', async () => {
    const complete = await run({ manifest: { id: 'sample' }, ...methods });
    expect(complete.ready).toEqual({ complete: true, manifest: { id: 'sample' } });
    // Nothing of this is what the server expects, which will say so.
    const partial = await run({ manifest: { at: new Date() }, search: 1 });
    expect(partial.ready).toEqual({ complete: false, manifest: undefined });
    expect((await start('export default null;')).ready).toMatchObject({ complete: false });
  });

  it.each([
    ['throw new RangeError("secret")', 'RangeError'],
    ['throw "secret"', 'PluginImportError'],
    ['import "./other.js"', /^(TypeError|Error)$/],
  ])('reports what it could not load: %s', async (code, reason) => {
    await expect(start(code)).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      reason: expect.stringMatching(reason) as string,
    });
  });

  it('calls methods of the provider with a context like the one of the server', async () => {
    let seen: ProviderContext | undefined;
    const plugin = {
      ...methods,
      secret: 'own',
      search(this: { secret: string }, query: unknown, context: ProviderContext) {
        seen = context;
        return { query, own: this.secret, now: context.clock.now() >= 1000 };
      },
      health: (context: unknown, ...rest: unknown[]) => [typeof context, rest.length],
    };
    const { connection } = await run(plugin);
    const offers = new Map([['scraper.fetch', () => Promise.resolve()]]);
    await expect(
      connection.call('search', { title: 'x' }, callContext({ config: { a: 1 }, offers })),
    ).resolves.toEqual({ query: { title: 'x' }, own: 'own', now: true });
    expect(seen).toMatchObject({ config: { a: 1 }, deadline: 6000 });
    expect(Object.keys(seen ?? {}).sort()).toEqual([
      'clock',
      'config',
      'deadline',
      'logger',
      'scraper',
      'signal',
    ]);
    expect(Object.isFrozen(seen)).toBe(true);
    // The call is over for whatever the plugin has left behind.
    expect(seen?.signal.aborted).toBe(true);
    await expect(connection.call('health', undefined, callContext())).resolves.toEqual([
      'object',
      0,
    ]);
  });

  it('passes on requests, and errors that a plugin can recognize', async () => {
    const plugin = {
      ...methods,
      health: async ({ scraper, cache }: ProviderContext) => {
        const { body } = await scraper.fetch({ url: 'https://x' } as never);
        const error = await scraper
          .fetch({ url: 'no' } as never)
          .catch((thrown: unknown) => thrown);
        const { name, code, message, retry } = error as ProviderError;
        const other = await scraper
          .fetch(undefined as never)
          .catch((thrown: unknown) => (thrown as Error).name);
        await cache?.set('key', { at: new Date() } as never, 1);
        return { text: Buffer.from(body).toString(), name, code, message, retry, other };
      },
    };
    const { connection } = await run(plugin);
    const set = vi.fn(() => Promise.resolve());
    const fetch = vi.fn((request: unknown) => {
      const url = (request as { url: string } | null)?.url;
      if (url === 'https://x') return Promise.resolve({ status: 200, body: Buffer.from('page') });
      return Promise.reject(
        url === undefined
          ? new RangeError('secret')
          : new ProviderError('RATE_LIMITED', 'Slowly', { retry: { retryAfterMs: 9 } }),
      );
    });
    const offers = new Map<string, (...args: readonly unknown[]) => Promise<unknown>>([
      ['scraper.fetch', fetch],
      ['cache.set', set],
    ]);
    await expect(connection.call('health', undefined, callContext({ offers }))).resolves.toEqual({
      text: 'page',
      name: 'ProviderError',
      code: 'RATE_LIMITED',
      message: 'Slowly',
      retry: { retryAfterMs: 9 },
      other: 'RangeError',
    });
    // The cache of the server refuses it, as it would have refused the value itself.
    expect(set).toHaveBeenCalledWith('key', null, 1);
  });

  it('ends requests with their call, and refuses later ones', async () => {
    let late: Promise<unknown> | undefined;
    let context: ProviderContext | undefined;
    const plugin = {
      ...methods,
      health: (given: ProviderContext) => {
        context = given;
        late = given.scraper.fetch({} as never).catch((error: unknown) => error);
      },
    };
    const { connection } = await run(plugin);
    const offers = new Map([['scraper.fetch', () => new Promise<unknown>(() => undefined)]]);
    await connection.call('health', undefined, callContext({ offers }));
    await expect(late).resolves.toMatchObject({ code: 'CANCELLED' });
    await expect(context?.scraper.fetch({} as never)).rejects.toMatchObject({ code: 'CANCELLED' });
    context?.logger.info('nobody listens');
  });

  it.each([
    [new DOMException('x', 'TimeoutError'), 'TimeoutError'],
    [undefined, 'AbortError'],
  ])('tells the plugin that its call was given up', async (reason, name) => {
    const plugin = {
      ...methods,
      health: ({ signal }: ProviderContext) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            resolve((signal.reason as Error).name);
          });
        }),
    };
    const { connection } = await run(plugin);
    const controller = new AbortController();
    const answer = connection.call('health', undefined, callContext({ signal: controller.signal }));
    setTimeout(() => {
      controller.abort(reason);
    }, 5);
    await expect(answer).resolves.toBe(name);
  });

  it('cuts and cleans what a plugin logs', async () => {
    const plugin = {
      ...methods,
      health: ({ logger }: ProviderContext) => {
        const many = Object.fromEntries(
          Array.from({ length: 60 }, (_, index) => [`k${String(index)}`, 1]),
        );
        logger.warn('x'.repeat(20_000), {
          text: 'y'.repeat(20_000),
          big: Infinity,
          deep: {} as never,
          no: null,
        });
        logger.info('many', many);
        logger.debug('none');
      },
    };
    const { connection } = await run(plugin);
    const logger = createFakeLogger();
    await connection.call('health', undefined, callContext({ logger }));
    const [first, second, third] = logger.entries;
    expect(first?.message).toHaveLength(16_000);
    expect(first?.fields).toMatchObject({ big: 'Infinity', deep: '[OMITTED]', no: null });
    expect(first?.fields?.['text']).toHaveLength(16_000);
    expect(Object.keys(second?.fields ?? {})).toHaveLength(50);
    expect(third?.fields).toEqual({});
  });

  it.each<[string, unknown, string]>([
    ['is no JSON', { items: [new Date()] }, 'items.0: not a JSON value'],
    ['is too large', 'x'.repeat(9 * 1024 * 1024), 'output: not a JSON value'],
  ])('refuses a result that %s, and goes on', async (_name, result, message) => {
    const { connection } = await run({ ...methods, health: () => result, search: () => 1 });
    await expect(connection.call('health', undefined, callContext())).rejects.toThrow(message);
    await expect(connection.call('search', {}, callContext())).resolves.toBe(1);
  });

  it('passes on what a provider throws', async () => {
    const { connection } = await run({
      ...methods,
      health: () => Promise.reject(new ProviderError('ACCESS_DENIED', 'secret')),
    });
    await expect(connection.call('health', undefined, callContext())).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
      message: 'Reported by the plugin',
    });
  });

  it('ends with the socket, and announces a crash', async () => {
    const { events, exit, process, logger } = await run(methods);
    events.emit('uncaughtExceptionMonitor', new RangeError('secret'));
    await vi.waitFor(() => {
      expect(logger.entries).toMatchObject([{ fields: { error: 'RangeError' } }]);
    });
    events.emit('uncaughtExceptionMonitor', new ProviderError('ACCESS_DENIED', 'secret'));
    await vi.waitFor(() => {
      expect(logger.entries[1]).toMatchObject({ fields: { error: 'ProviderError' } });
    });
    process.far.destroy(new Error('gone'));
    await vi.waitFor(() => {
      expect(exit.mock.calls).toEqual([[1], [0]]);
    });
  });
});
