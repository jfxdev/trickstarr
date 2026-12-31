import { sanitizeText, type Category } from '@trickstarr/sdk';
import { AppError } from './errors.js';

/** A node of Gardarr, which it calls a worker: one qBittorrent. */
export interface GardarrNode {
  readonly id: string;
  readonly name: string;
  /** Whether Gardarr could reach it just now. */
  readonly active: boolean;
}

export interface GardarrCategory {
  readonly id: string;
  /** Exactly as Gardarr spells it, because qBittorrent takes another spelling for another category. */
  readonly name: string;
  readonly defaultTags: readonly string[];
  readonly defaultDirectories: readonly string[];
  readonly preferredNodeId: string | null;
  /** Absent for kinds that Trickstarr does not search for, such as music. */
  readonly mediaType: Category | null;
}

export const PRESET_LIMITS = Object.freeze({
  tags: 20,
  tagLength: 64,
  directoryLength: 512,
  /** Of the names and IDs that Gardarr gives. */
  referenceLength: 255,
});

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A node is part of a path, so nothing but a UUID may stand for one. */
export const isNodeId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

const isPlainText = (value: unknown, maxLength: number): value is string =>
  typeof value === 'string' &&
  value !== '' &&
  value.length <= maxLength &&
  sanitizeText(value) === value &&
  !/[\t\n]/.test(value);

/** Gardarr takes a comma for the end of a tag, and refuses it. */
export const isTag = (value: unknown): value is string =>
  isPlainText(value, PRESET_LIMITS.tagLength) && !value.includes(',');

/** An absolute path that says where it leads. Whether it exists is known to the node alone. */
export const isDirectory = (value: unknown): value is string =>
  isPlainText(value, PRESET_LIMITS.directoryLength) &&
  value.startsWith('/') &&
  !value.split('/').some((segment) => segment === '..' || segment === '.');

export type GardarrReason =
  /** It did not answer, or its answer says that it cannot. */
  | 'GARDARR_UNAVAILABLE'
  | 'GARDARR_TOKEN_REFUSED'
  | 'GARDARR_RATE_LIMITED'
  /** The answer is not one that this version understands. */
  | 'GARDARR_ANSWER_INVALID'
  /** Too many things are waiting, or the server is stopping. */
  | 'GARDARR_BUSY';

/** Raised by the integration with Gardarr. Messages contain no answer, address, hash or magnet link. */
export class GardarrError extends AppError {
  readonly reason: GardarrReason;
  readonly retryAfterMs: number | undefined;

  constructor(
    reason: GardarrReason,
    message: string,
    options: { readonly fields?: readonly string[]; readonly retryAfterMs?: number } = {},
  ) {
    super('GARDARR_FAILED', message, options.fields ?? []);
    this.reason = reason;
    this.retryAfterMs = options.retryAfterMs;
  }
}
