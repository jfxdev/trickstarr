import { ProviderError } from '@trickstarr/sdk';
import { describe, expect, it } from 'vitest';
import {
  describeThrown,
  pack,
  stackOf,
  toJson,
  unpack,
} from '../../src/infrastructure/plugin-process/values.js';

class Page {
  readonly items = [1, 'two', null, true];
  readonly next = undefined;
}

describe('values', () => {
  it('are copied as JSON, without what is undefined', () => {
    expect(toJson(new Page())).toEqual({ items: [1, 'two', null, true] });
    expect(Object.keys(toJson(new Page()) as object)).toEqual(['items']);
  });

  it('keep a hostile key visible, so that the server can refuse it', () => {
    const copy = toJson(JSON.parse('{"__proto__":{"admin":true}}')) as object;
    expect(Object.keys(copy)).toEqual(['__proto__']);
    expect('admin' in copy).toBe(false);
  });

  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  it.each<[string, unknown, string | RegExp]>([
    ['a date', { at: new Date(0) }, 'at'],
    ['not a number', { list: [1, NaN] }, 'list.1'],
    ['a function', { a: { b: () => 1 } }, 'a.b'],
    ['a map', new Map(), ''],
    ['a big number', { size: 1n }, 'size'],
    ['bytes where the contract has none', { deep: { bytes: new Uint8Array(1) } }, 'deep.bytes'],
    ['a cycle', cycle, /^self(\.self)+$/],
  ])('are refused with their place: %s', (_name, value, at) => {
    expect(() => toJson(value)).toThrow(
      expect.objectContaining({
        name: 'NotJson',
        at: expect.stringMatching(at) as string,
      }) as Error,
    );
  });

  it('carry bytes where the contract has them', () => {
    const body = Buffer.from('content');
    const packed = pack({ status: 200, body });
    expect(packed).toEqual({ wire: { value: { status: 200 }, bytesAt: 'body' }, bytes: body });
    expect(unpack(packed.wire, body)).toEqual({ status: 200, body });
    expect(pack(undefined)).toEqual({ wire: {} });
    expect(unpack({}, body)).toBeUndefined();
    expect(unpack({ value: 'text', bytesAt: 'body' }, body)).toBe('text');
  });
});

describe('errors', () => {
  it.each<[string, unknown, object]>([
    [
      'one of the SDK',
      new ProviderError('ACCESS_DENIED', 'secret'),
      { kind: 'typed', code: 'ACCESS_DENIED' },
    ],
    [
      'one with a hint',
      new ProviderError('RATE_LIMITED', 'secret', { retry: { retryAfterMs: 5 } }),
      { kind: 'typed', code: 'RATE_LIMITED', retryAfterMs: 5 },
    ],
    ['another', new TypeError('secret'), { kind: 'other', name: 'TypeError' }],
    ['no error', 'secret', { kind: 'other', name: null }],
    [
      'one with a wrong hint',
      Object.assign(new Error('secret'), {
        name: 'ProviderError',
        code: 'ACCESS_DENIED',
        retry: { retryAfterMs: 'secret' },
      }),
      { kind: 'other', name: 'ProviderError' },
    ],
    [
      'one without a name',
      Object.assign(new Error('x'), { name: 5 }),
      { kind: 'other', name: null },
    ],
    [
      'one that throws when somebody looks at it',
      Object.defineProperty(new Error('x'), 'name', {
        get: () => {
          throw new Error('secret');
        },
      }),
      { kind: 'other', name: null },
    ],
  ])('are described without their message: %s', (_name, thrown, expected) => {
    expect(describeThrown(thrown)).toEqual(expected);
  });

  it('show where they come from, and not what they say', () => {
    const lines = stackOf(new Error('secret\n    at secret'));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(10);
    expect(lines.every((line) => line.startsWith('at '))).toBe(true);
    expect(lines.join()).not.toContain('secret');
    expect(stackOf('text')).toEqual([]);
    const hostile = new Error('x');
    Object.defineProperty(hostile, 'stack', {
      get: () => {
        throw new Error('secret');
      },
    });
    expect(stackOf(hostile)).toEqual([]);
  });
});
