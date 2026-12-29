/**
 * What the server and the process of a plugin say to each other. The process runs this file, too, so it imports nothing.
 * The server checks what it receives with the schemas in `messages.ts`. See ADR 035.
 */

/** A frame from the process. A torrent has at most 5 MiB, a page of a provider 2 MiB. */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** Characters of one text in the log. The logger of the server cuts it further, after it has removed secrets. */
export const MAX_LOG_TEXT = 16_000;
export const MAX_LOG_FIELDS = 50;
export const MAX_STACK_LINES = 10;

export const OPERATIONS = ['search', 'resolve', 'health'] as const;
export type Operation = (typeof OPERATIONS)[number];

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** An error without its message, which could quote anything, unless the server has written it. */
export type WireError =
  | {
      readonly kind: 'typed';
      readonly code: string;
      readonly retryAfterMs?: number;
      readonly message?: string;
    }
  /** `name` is `null` for something that is no error. */
  | { readonly kind: 'other'; readonly name: string | null };

/** Bytes cannot be JSON. They follow the message, and `bytesAt` names the property they belong to. */
export interface WireValue {
  /** Absent for `undefined`. */
  readonly value?: unknown;
  readonly bytesAt?: string;
}

export type ToPlugin =
  /** Followed by the verified plugin. */
  | { readonly type: 'init'; readonly id: string }
  | {
      readonly type: 'call';
      readonly call: number;
      readonly operation: Operation;
      /** The query or the reference. Absent for `health`. */
      readonly argument?: unknown;
      readonly config: unknown;
      /** Time of the server. Its clock may be another one than that of the system. */
      readonly now: number;
      readonly timeoutMs: number;
      /** What the context of this call has, as `part.method`. */
      readonly offers: readonly string[];
    }
  | { readonly type: 'cancel'; readonly call: number; readonly timeout: boolean }
  | ({ readonly type: 'reply'; readonly request: number } & (
      | { readonly ok: true; readonly result: WireValue }
      | { readonly ok: false; readonly error: WireError }
    ))
  | { readonly type: 'ping'; readonly nonce: number };

export type FromPlugin =
  | {
      readonly type: 'ready';
      /** Whether it has all the methods of a provider. */
      readonly complete: boolean;
      readonly manifest?: unknown;
    }
  | { readonly type: 'failed'; readonly name: string | null; readonly stack: readonly string[] }
  /** The last words before an error that nobody has caught ends the process. */
  | { readonly type: 'crash'; readonly name: string | null; readonly stack: readonly string[] }
  | { readonly type: 'result'; readonly call: number; readonly result: WireValue }
  /** The provider returned something that cannot be JSON. */
  | { readonly type: 'invalid'; readonly call: number; readonly at: string }
  | { readonly type: 'error'; readonly call: number; readonly error: WireError }
  | {
      readonly type: 'request';
      readonly call: number;
      readonly request: number;
      readonly operation: string;
      readonly args: readonly unknown[];
    }
  | {
      readonly type: 'log';
      readonly call: number;
      readonly level: LogLevel;
      readonly message: string;
      readonly fields: Readonly<Record<string, string | number | boolean | null>>;
    }
  | { readonly type: 'pong'; readonly nonce: number };
