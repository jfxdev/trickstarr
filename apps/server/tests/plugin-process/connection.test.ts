import { ProviderError } from '@trickstarr/sdk';
import { createFakeLogger } from '@trickstarr/provider-testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect } from '../../src/infrastructure/plugin-process/connection.js';
import type { ProcessLimits } from '../../src/infrastructure/plugin-process/limits.js';
import { PROCESS_LIMITS } from '../../src/infrastructure/plugin-process/limits.js';
import { callContext, fakeProcess, played } from '../support/plugin-process.js';

const ARTIFACT = Buffer.from('code');
/** A plugin that has been loaded. */
async function loaded(limits: Partial<ProcessLimits> = {}) {
  const plugin = played(limits);
  const ready = plugin.connection.load('sample', ARTIFACT);
  plugin.say({ type: 'ready', complete: true, manifest: { id: 'sample' } });
  await ready;
  return plugin;
}
const outcome = async (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'resolved',
    (error: unknown) => error,
  );

afterEach(() => {
  vi.useRealTimers();
});

describe('loading', () => {
  it('hands over the plugin, and nothing about the server', async () => {
    const { connection, heard, say } = played();
    const ready = connection.load('sample', ARTIFACT);
    await expect(heard('init')).resolves.toEqual({ type: 'init', id: 'sample' });
    say({ type: 'ready', complete: false, manifest: { id: 'other' } });
    // Whether the manifest is right is for the registry to say.
    await expect(ready).resolves.toEqual({ complete: false, manifest: { id: 'other' } });
  });

  it('fails with the class of the error, never with its text', async () => {
    const { connection, say, logger } = played();
    const ready = connection.load('sample', ARTIFACT);
    say({ type: 'failed', name: 'TypeError', stack: ['at plugin:1'] });
    await expect(ready).rejects.toMatchObject({ code: 'IMPORT_FAILED', reason: 'TypeError' });
    expect(logger.entries).toMatchObject([
      { level: 'warn', fields: { error: 'TypeError', stack: 'at plugin:1' } },
    ]);

    const strange = played();
    const second = strange.connection.load('sample', ARTIFACT);
    strange.say({ type: 'failed', name: 'my secret', stack: [] });
    await expect(second).rejects.toMatchObject({ reason: 'unnamed error' });
  });

  it.each([
    [{ code: 3 }, 'IMPORT_FAILED'],
    [{ code: null, signal: 'SIGABRT' }, 'OUT_OF_MEMORY'],
    [{ code: null, signal: 'SIGKILL' }, 'OUT_OF_MEMORY'],
    [{ code: null, signal: 'SIGSEGV' }, 'IMPORT_FAILED'],
  ] as const)('fails if the process ends with %o', async ({ code, ...rest }, expected) => {
    const { connection, process } = played();
    const ready = connection.load('sample', ARTIFACT);
    process.exit(code, 'signal' in rest ? rest.signal : null);
    await expect(ready).rejects.toMatchObject({ code: expected });
  });

  it('fails if no process could be started', async () => {
    const process = fakeProcess({ started: false });
    const connection = connect({
      process,
      limits: PROCESS_LIMITS,
      logger: createFakeLogger(),
    });
    await expect(connection.load('sample', ARTIFACT)).rejects.toMatchObject({
      code: 'PROCESS_FAILED',
    });
  });

  it('has a time limit, after which the process ends', async () => {
    const { connection, process } = played({ startMs: 20 });
    await expect(connection.load('sample', ARTIFACT)).rejects.toMatchObject({
      code: 'START_TIMEOUT',
    });
    expect(process.kills()).toBeGreaterThan(0);
  });
});

describe('a call', () => {
  it('takes its arguments, its own configuration and the time left', async () => {
    const { connection, heard, say } = await loaded();
    const answer = connection.call(
      'search',
      { title: 'reel' },
      callContext({ config: { key: 'own' }, offers: new Map([['scraper.fetch', vi.fn()]]) }),
    );
    await expect(heard('call')).resolves.toEqual({
      type: 'call',
      call: 1,
      operation: 'search',
      argument: { title: 'reel' },
      config: { key: 'own' },
      now: 1000,
      timeoutMs: 5000,
      offers: ['scraper.fetch'],
    });
    say(
      { type: 'result', call: 1, result: { value: { type: 'torrent' }, bytesAt: 'bytes' } },
      Buffer.from('torrent'),
    );
    await expect(answer).resolves.toEqual({
      type: 'torrent',
      bytes: new Uint8Array(Buffer.from('torrent')),
    });
    // Once is enough, and there is no call with this number.
    say({ type: 'result', call: 1, result: {} });
    say({ type: 'error', call: 77, error: { kind: 'other', name: null } });
    const second = connection.call('health', undefined, callContext());
    say({ type: 'result', call: 2, result: {} });
    await expect(second).resolves.toBeUndefined();
  });

  it.each<[string, object, unknown]>([
    [
      'a typed error',
      { kind: 'typed', code: 'RATE_LIMITED', retryAfterMs: 5 },
      expect.objectContaining({
        code: 'RATE_LIMITED',
        message: 'Reported by the plugin',
        retry: { retryAfterMs: 5 },
      }),
    ],
    [
      'a typed error without a hint',
      { kind: 'typed', code: 'ACCESS_DENIED' },
      expect.objectContaining({ code: 'ACCESS_DENIED' }),
    ],
    [
      'an unknown code',
      { kind: 'typed', code: 'MINE' },
      expect.objectContaining({ message: 'unknown code' }),
    ],
    [
      'another error',
      { kind: 'other', name: 'TypeError' },
      expect.objectContaining({ name: 'TypeError', message: 'Thrown by the plugin' }),
    ],
    ['no error at all', { kind: 'other', name: null }, undefined],
  ])('ends with %s', async (_name, error, expected) => {
    const { connection, say } = await loaded();
    const answer = connection.call('health', undefined, callContext());
    say({ type: 'error', call: 1, error });
    expect(await outcome(answer)).toEqual(expected);
  });

  it.each([
    ['items.0.date', 'items.0.date: not a JSON value'],
    ['secret text', 'output: not a JSON value'],
  ])('ends as invalid output if its result cannot travel: %s', async (at, problem) => {
    const { connection, say } = await loaded();
    const answer = connection.call('health', undefined, callContext());
    say({ type: 'invalid', call: 1, at });
    await expect(answer).rejects.toMatchObject({ name: 'InvalidOutput', message: problem });
  });

  it.each([
    [new DOMException('late', 'TimeoutError'), true],
    [new DOMException('gone', 'AbortError'), false],
  ])('passes on that it was given up: %s', async (reason, timeout) => {
    const { connection, heard, say } = await loaded();
    const controller = new AbortController();
    const answer = connection.call('health', undefined, callContext({ signal: controller.signal }));
    controller.abort(reason);
    await expect(heard('cancel')).resolves.toEqual({ type: 'cancel', call: 1, timeout });
    // It stays open until the plugin has returned.
    say({ type: 'result', call: 1, result: { value: 1 } });
    await expect(answer).resolves.toBe(1);

    void outcome(connection.call('health', undefined, callContext({ signal: controller.signal })));
    await expect(heard('cancel', 1)).resolves.toMatchObject({ call: 2 });
  });

  it('that has ended is not given up any more', async () => {
    const { connection, heard, say } = await loaded();
    const controller = new AbortController();
    const answer = connection.call('health', undefined, callContext({ signal: controller.signal }));
    say({ type: 'result', call: 1, result: {} });
    await answer;
    controller.abort();
    void outcome(connection.call('health', undefined, callContext()));
    await heard('call', 1);
    await expect(Promise.race([heard('cancel'), Promise.resolve('none')])).resolves.toBe('none');
  });

  it('ends when the process does, and later ones are refused', async () => {
    const { connection, process } = await loaded();
    const answer = outcome(connection.call('health', undefined, callContext()));
    process.exit(1);
    expect(await answer).toMatchObject({ message: 'The process of the plugin has ended' });
    await expect(connection.ended).resolves.toMatchObject({
      code: 'CRASHED',
      reason: 'exit code 1',
    });
    await expect(connection.call('health', undefined, callContext())).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  it('writes to the log of its own request, up to a limit', async () => {
    const { connection, say } = await loaded({ logLinesPerCall: 2 });
    const logger = createFakeLogger();
    const answer = connection.call('health', undefined, callContext({ logger }));
    for (const message of ['one', 'two', 'three']) {
      say({ type: 'log', call: 1, level: 'info', message, fields: { n: 1 } });
    }
    say({ type: 'log', call: 9, level: 'info', message: 'nobody', fields: {} });
    say({ type: 'result', call: 1, result: {} });
    await answer;
    expect(logger.entries).toMatchObject([
      { level: 'info', message: 'one', fields: { n: 1 } },
      { message: 'two' },
    ]);
  });
});

describe('what a plugin asks for', () => {
  const asking = async (offer: () => Promise<unknown>, limits: Partial<ProcessLimits> = {}) => {
    const plugin = await loaded(limits);
    const offers = new Map([['scraper.fetch', offer]]);
    void outcome(plugin.connection.call('health', undefined, callContext({ offers })));
    const ask = (request: number, overrides: object = {}) =>
      plugin.say({
        type: 'request',
        call: 1,
        request,
        operation: 'scraper.fetch',
        args: [{ url: 'x' }],
        ...overrides,
      });
    return { ...plugin, ask };
  };

  it('is answered with bytes', async () => {
    const offer = vi.fn(() => Promise.resolve({ status: 200, body: new Uint8Array([1]) }));
    const { ask, heard } = await asking(offer);
    ask(4);
    await expect(heard('reply')).resolves.toEqual({
      type: 'reply',
      request: 4,
      ok: true,
      result: { value: { status: 200 }, bytesAt: 'body' },
    });
    expect(offer).toHaveBeenCalledWith({ url: 'x' });
  });

  it('is refused with the code and message of the server, and other errors by their class', async () => {
    const errors: Error[] = [new ProviderError('ACCESS_DENIED', 'The host'), new TypeError('x')];
    const { ask, heard } = await asking(() => Promise.reject(errors.shift() ?? new Error('none')));
    ask(1);
    ask(2);
    await expect(heard('reply')).resolves.toMatchObject({
      ok: false,
      error: { kind: 'typed', code: 'ACCESS_DENIED', message: 'The host' },
    });
    await expect(heard('reply', 1)).resolves.toMatchObject({
      error: { kind: 'other', name: 'TypeError' },
    });
  });

  it('is limited in number', async () => {
    let finish = (): void => undefined;
    const offer = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const { ask, heard } = await asking(offer, { openRequests: 1 });
    ask(1);
    ask(2);
    await expect(heard('reply')).resolves.toMatchObject({
      request: 2,
      error: { code: 'UNAVAILABLE' },
    });
    finish();
    await expect(heard('reply', 1)).resolves.toMatchObject({ request: 1, ok: true });
    ask(3);
    await vi.waitFor(() => {
      expect(offer).toHaveBeenCalledTimes(2);
    });
  });

  it('is ignored without a call that is open', async () => {
    const offer = vi.fn(() => Promise.resolve());
    const { ask, heard, connection, say } = await asking(offer);
    ask(1, { call: 5 });
    ask(2);
    await heard('reply');
    expect(offer).toHaveBeenCalledTimes(1);
    say({ type: 'result', call: 1, result: {} });
    ask(3);
    void outcome(connection.call('health', undefined, callContext()));
    await heard('call', 1);
    expect(offer).toHaveBeenCalledTimes(1);
  });

  it('cannot be something that the call does not have', async () => {
    const { ask, connection } = await asking(() => Promise.resolve());
    ask(1, { operation: 'cache.get' });
    await expect(connection.ended).resolves.toMatchObject({ code: 'PROTOCOL_VIOLATION' });
  });
});

describe('messages against the rules', () => {
  it.each<[string, object]>([
    ['an unknown type', { type: 'grant' }],
    ['a surplus field', { type: 'pong', nonce: 1, id: 'other' }],
    ['a text that is too long', { type: 'result', call: 1, result: { bytesAt: '__proto__' } }],
    [
      'too many arguments',
      { type: 'request', call: 1, request: 1, operation: 'x', args: [1, 2, 3, 4, 5, 6] },
    ],
    [
      'too many fields',
      {
        type: 'log',
        call: 1,
        level: 'info',
        message: '',
        fields: Object.fromEntries(
          Array.from({ length: 51 }, (_, index) => [`f${String(index)}`, 1]),
        ),
      },
    ],
    ['no object', []],
  ])('end the process: %s', async (_name, message) => {
    const { connection, say, process } = await loaded();
    const answer = outcome(connection.call('health', undefined, callContext()));
    say(message);
    await expect(connection.ended).resolves.toMatchObject({ code: 'PROTOCOL_VIOLATION' });
    expect(await answer).toBeInstanceOf(Error);
    expect(process.kills()).toBeGreaterThan(0);
  });

  it('end the process if they are no frame at all', async () => {
    const { connection, process } = await loaded();
    process.far.write(Buffer.alloc(64, 0xff));
    process.far.write(Buffer.alloc(64, 0xff));
    await expect(connection.ended).resolves.toMatchObject({ code: 'PROTOCOL_VIOLATION' });
  });

  it.each<[string, Partial<ProcessLimits>]>([
    ['many', { messagesPerSecond: 1, messageBurst: 20 }],
    ['large', { bytesPerSecond: 1, byteBurst: 500 }],
  ])('end the process if they are too %s', async (_name, limits) => {
    const { connection, say } = await loaded(limits);
    for (let nonce = 1; nonce <= 25; nonce += 1) say({ type: 'pong', nonce });
    await expect(connection.ended).resolves.toMatchObject({
      code: 'PROTOCOL_VIOLATION',
      reason: 'sent too much',
    });
  });
});

describe('a process that is looked after', () => {
  const quick = { checkMs: 5, missedChecks: 3 };

  it('goes on as long as it answers', async () => {
    const { heard, say, connection, process } = await loaded(quick);
    for (let index = 0; index < 8; index += 1) {
      const { nonce } = await heard('ping', index);
      say({ type: 'pong', nonce });
    }
    expect(process.kills()).toBe(0);
    connection.kill();
    await expect(connection.ended).resolves.toMatchObject({ code: 'CRASHED' });
  });

  it('is ended if it does not answer', async () => {
    const { connection } = await loaded(quick);
    await expect(connection.ended).resolves.toMatchObject({
      code: 'UNRESPONSIVE',
      reason: 'does not answer',
    });
  });

  it('is ended if it takes too much memory', async () => {
    const { connection, process } = await loaded({ checkMs: 5, residentBytes: 100 });
    process.resident = 101;
    expect(connection.residentBytes()).toBe(101);
    await expect(connection.ended).resolves.toMatchObject({ code: 'OUT_OF_MEMORY' });
  });

  it('is ended if calls that were given up do not return', async () => {
    const { connection } = await loaded({
      checkMs: 5,
      lostCalls: 2,
      lostCallMs: 10,
      missedChecks: 999,
    });
    const signal = AbortSignal.abort();
    const calls = [1, 2].map(() =>
      outcome(connection.call('health', undefined, callContext({ signal }))),
    );
    await expect(connection.ended).resolves.toMatchObject({
      code: 'UNRESPONSIVE',
      reason: 'calls do not return',
    });
    expect(await Promise.all(calls)).toHaveLength(2);
  });

  it('is ended if it does not read', async () => {
    const process = fakeProcess();
    const connection = connect({
      process,
      logger: createFakeLogger(),
      limits: { ...PROCESS_LIMITS, unreadBytes: 100 },
    });
    const ready = connection.load('sample', Buffer.alloc(1000));
    await expect(ready).rejects.toMatchObject({ code: 'UNRESPONSIVE' });
  });

  it('is ended if it closes the socket', async () => {
    const { connection, process } = await loaded();
    process.socket.destroy();
    await connection.ended;
    expect(process.kills()).toBeGreaterThan(0);
  });

  it('says why it is about to crash', async () => {
    const { connection, say, process, logger } = await loaded();
    say({ type: 'crash', name: 'RangeError', stack: ['at plugin:2'] });
    process.exit(1);
    await expect(connection.ended).resolves.toMatchObject({ code: 'CRASHED' });
    expect(logger.entries).toMatchObject([{ level: 'error', fields: { error: 'RangeError' } }]);
  });
});
