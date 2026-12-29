import { MAX_STACK_LINES, type WireError, type WireValue } from './protocol.js';

/** Deeper than any value of the SDK. Also ends cycles. */
const MAX_DEPTH = 32;

/** Names the place in a value that JSON would lose or change without saying so. */
export class NotJson extends Error {
  override readonly name = 'NotJson';
  constructor(readonly at: string) {
    super('not a JSON value');
  }
}

/** A copy that is exactly what will arrive. */
export const toJson = (value: unknown): unknown => copy(value, '', 1);

function copy(value: unknown, path: string, depth: number): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || depth > MAX_DEPTH) throw new NotJson(path);
  const at = (key: string | number) => (path === '' ? String(key) : `${path}.${String(key)}`);
  if (Array.isArray(value)) {
    return Array.from(value as readonly unknown[], (item, index) =>
      copy(item, at(index), depth + 1),
    );
  }
  // Instances of classes have been accepted as long as their fields are right. A date or a map has no such fields.
  if (Object.prototype.toString.call(value) !== '[object Object]') throw new NotJson(path);
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    // `undefined` and an absent property mean the same to every schema of the SDK.
    if (item === undefined) continue;
    // Defined, because assigning to `__proto__` would hide a key that the server has to refuse.
    Object.defineProperty(result, key, {
      value: copy(item, at(key), depth + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

/** Where the contract has bytes: in the body of a response and in a torrent. */
const BYTES = ['body', 'bytes'];

/**
 * Takes a value apart for a frame. Throws `NotJson` for anything that would arrive as something else, such as a date or
 * `NaN`, because the server would take it for what the provider has said.
 */
export function pack(value: unknown): { readonly wire: WireValue; readonly bytes?: Uint8Array } {
  if (value === undefined) return { wire: {} };
  if (typeof value === 'object' && value !== null) {
    for (const bytesAt of BYTES) {
      const bytes = (value as Record<string, unknown>)[bytesAt];
      if (!(bytes instanceof Uint8Array)) continue;
      return { wire: { value: toJson({ ...value, [bytesAt]: undefined }), bytesAt }, bytes };
    }
  }
  return { wire: { value: toJson(value) } };
}

export function unpack({ value, bytesAt }: WireValue, bytes: Uint8Array): unknown {
  if (bytesAt === undefined || typeof value !== 'object' || value === null) return value;
  return { ...value, [bytesAt]: bytes };
}

/** Even a look at what was thrown can throw. */
export function describeThrown(error: unknown): WireError {
  try {
    if (!(error instanceof Error)) return { kind: 'other', name: null };
    const { name, code, retry } = error as {
      readonly name?: unknown;
      readonly code?: unknown;
      readonly retry?: { readonly retryAfterMs?: unknown };
    };
    if (name !== 'ProviderError' || typeof code !== 'string' || code.length > 100) {
      return { kind: 'other', name: typeof name === 'string' ? name.slice(0, 100) : null };
    }
    if (retry === undefined) return { kind: 'typed', code };
    const { retryAfterMs } = retry;
    return typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)
      ? { kind: 'typed', code, retryAfterMs }
      : { kind: 'other', name };
  } catch {
    return { kind: 'other', name: null };
  }
}

/** Where an error comes from, without its message. */
export function stackOf(error: unknown): readonly string[] {
  try {
    if (!(error instanceof Error)) return [];
    return (error.stack ?? '')
      .replace(error.message, '')
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .slice(0, MAX_STACK_LINES)
      .map((line) => line.trim().slice(0, 300));
  } catch {
    return [];
  }
}
