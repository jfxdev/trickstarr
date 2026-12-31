import { CATEGORIES, sanitizeText, type Category } from '@trickstarr/sdk';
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

/** What Gardarr says about a torrent that it has, without its magnet link. */
export interface GardarrTorrent {
  readonly category: string;
  readonly tags: readonly string[];
}

/** A place by its ID, with the name that it had when it was last seen. */
export interface NamedReference {
  readonly id: string;
  readonly name: string;
}

/** What the operator enters. */
export interface PresetDraft {
  readonly name: string;
  /** For what kind of release it is offered first. */
  readonly mediaType: Category | null;
  readonly nodeId: string;
  readonly categoryId: string;
  readonly tags: readonly string[];
  /** Absent: Gardarr uses the first directory of the category. */
  readonly directory: string | null;
}

/** Choices for sending a torrent, registered by the operator. Holds no secret. */
export interface GardarrPreset {
  readonly id: string;
  readonly name: string;
  readonly mediaType: Category | null;
  readonly node: NamedReference;
  readonly category: NamedReference;
  readonly tags: readonly string[];
  readonly directory: string | null;
}

export const PRESET_LIMITS = Object.freeze({
  presets: 50,
  nameLength: 60,
  tags: 20,
  tagLength: 64,
  directoryLength: 512,
  /** Of the names and IDs that Gardarr gives. */
  referenceLength: 255,
});

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const INFO_HASH = /^[0-9a-f]{40}$/;

/** A node is part of a path, so nothing but a UUID may stand for one. */
export const isNodeId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);
export const isInfoHash = (value: unknown): value is string =>
  typeof value === 'string' && INFO_HASH.test(value);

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

const isUnique = (values: readonly string[]): boolean => new Set(values).size === values.length;

const isReference = (value: unknown): value is NamedReference => {
  if (typeof value !== 'object' || value === null) return false;
  const { id, name, ...rest } = value as Record<string, unknown>;
  return (
    isPlainText(id, PRESET_LIMITS.referenceLength) &&
    isPlainText(name, PRESET_LIMITS.referenceLength) &&
    Object.keys(rest).length === 0
  );
};

/** Names of the fields that are not as they should be. For the operator, and without the values. */
export function problemsOfChoices(
  choices: Readonly<Record<'tags' | 'directory', unknown>>,
): readonly string[] {
  const { tags, directory } = choices;
  const areTags = Array.isArray(tags) && tags.length <= PRESET_LIMITS.tags && tags.every(isTag);
  return [
    ...(areTags && isUnique(tags) ? [] : ['tags']),
    ...(directory === null || isDirectory(directory) ? [] : ['directory']),
  ];
}

export function problemsOfDescription(
  description: Readonly<Record<'name' | 'mediaType', unknown>>,
): readonly string[] {
  const { name, mediaType } = description;
  return [
    ...(isPlainText(name, PRESET_LIMITS.nameLength) ? [] : ['name']),
    ...(mediaType === null || CATEGORIES.includes(mediaType as Category) ? [] : ['mediaType']),
  ];
}

/** Names are compared as people read them. */
export const nameKey = (name: string): string => name.toLowerCase();

/** Reads one preset from a file. Accepts exactly the documented fields. */
function readPreset(value: unknown): GardarrPreset | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, name, mediaType, node, category, tags, directory, ...rest } = value as Record<
    string,
    unknown
  >;
  const isValid =
    Object.keys(rest).length === 0 &&
    isNodeId(id) &&
    isReference(node) &&
    isNodeId(node.id) &&
    isReference(category) &&
    problemsOfDescription({ name, mediaType }).length === 0 &&
    problemsOfChoices({ tags, directory }).length === 0;
  return isValid
    ? ({ id, name, mediaType, node, category, tags, directory } as GardarrPreset)
    : undefined;
}

/** The presets of a file or of an import, or `undefined` if anything about them is wrong. */
export function readPresets(value: unknown): readonly GardarrPreset[] | undefined {
  if (!Array.isArray(value) || value.length > PRESET_LIMITS.presets) return undefined;
  const presets = value.flatMap((item) => readPreset(item) ?? []);
  const isComplete =
    presets.length === value.length &&
    isUnique(presets.map(({ id }) => id)) &&
    isUnique(presets.map(({ name }) => nameKey(name)));
  return isComplete ? presets : undefined;
}

export type GardarrReason =
  /** It did not answer, or its answer says that it cannot. */
  | 'GARDARR_UNAVAILABLE'
  | 'GARDARR_TOKEN_REFUSED'
  | 'GARDARR_RATE_LIMITED'
  /** The answer is not one that this version understands. */
  | 'GARDARR_ANSWER_INVALID'
  /** It has refused to add the torrent, so nothing was added. */
  | 'GARDARR_REJECTED'
  /** Too many things are waiting, or the server is stopping. */
  | 'GARDARR_BUSY'
  /** An earlier attempt may still take effect. */
  | 'GARDARR_SEND_PENDING'
  | 'GARDARR_NODE_UNKNOWN'
  | 'GARDARR_NODE_INACTIVE'
  | 'GARDARR_CATEGORY_UNKNOWN'
  | 'CHOICES_INVALID'
  /** Torrent metadata, or anything else that is no magnet link. */
  | 'ARTIFACT_NOT_MAGNET'
  /** It names no torrent in the way that Gardarr can find again. */
  | 'MAGNET_UNSUPPORTED'
  /** The source leads to another torrent than the one that the operator has seen. */
  | 'ARTIFACT_CHANGED'
  | 'PRESET_INVALID'
  | 'PRESET_UNKNOWN'
  | 'PRESET_NAME_TAKEN'
  | 'PRESET_LIMIT_REACHED'
  /** Somebody has changed them since they were read. */
  | 'PRESETS_CHANGED'
  /** The file is damaged, or of a newer version. */
  | 'PRESETS_UNREADABLE'
  /** Nothing can be written. */
  | 'PRESETS_READ_ONLY';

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
