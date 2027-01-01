import { CATEGORIES, type Category } from '@trickstarr/sdk';
import { z } from 'zod';
import {
  isDirectory,
  isNodeId,
  isTag,
  PRESET_LIMITS,
  type GardarrCategory,
  type GardarrNode,
  type GardarrTorrent,
} from '../../domain/gardarr.js';

// What Gardarr 1.5.0 answers, as far as it is used. It promises no compatibility, so everything is checked, and other
// fields are ignored. Go writes `null` for an empty list, and leaves some fields out.

const MAX_NODES = 20;
const MAX_CATEGORIES = 200;
const MAX_TAGS = 2000;

const reference = z.string().min(1).max(PRESET_LIMITS.referenceLength);
const texts = z
  .array(z.string())
  .max(MAX_TAGS)
  .nullish()
  .transform((values) => values ?? []);

const nodes = z
  .array(
    z.object({
      uuid: z.string().refine(isNodeId),
      name: reference,
      status: z.string().max(100),
    }),
  )
  .max(MAX_NODES);

const categories = z
  .array(
    z.object({
      id: reference,
      name: reference,
      default_tags: texts,
      default_directories: texts,
      preferred_worker_id: z.string().max(100).nullish(),
      release_type: z.string().max(100).nullish(),
    }),
  )
  .max(MAX_CATEGORIES);

const tags = z
  .array(z.object({ name: z.string(), kind: z.string().nullish() }))
  .max(MAX_TAGS)
  .nullable();

const torrent = z.object({
  hash: z.string().max(100),
  category: z.string().max(1000),
  tags: texts,
  was_created: z.boolean().optional(),
});

const unique = (values: readonly string[]): readonly string[] => [...new Set(values)];

export const parseNodes = (value: unknown): readonly GardarrNode[] | undefined =>
  nodes
    .safeParse(value)
    .data?.map(({ uuid: id, name, status }) => ({ id, name, active: status === 'ACTIVE' }));

export const parseCategories = (value: unknown): readonly GardarrCategory[] | undefined =>
  categories.safeParse(value).data?.map((category) => ({
    id: category.id,
    name: category.name,
    // What could not be sent is no suggestion either.
    defaultTags: unique(category.default_tags.filter(isTag)).slice(0, PRESET_LIMITS.tags),
    defaultDirectories: unique(category.default_directories.filter(isDirectory)),
    preferredNodeId: isNodeId(category.preferred_worker_id) ? category.preferred_worker_id : null,
    mediaType: CATEGORIES.find((known) => known === category.release_type) ?? null,
  })) satisfies readonly { readonly mediaType: Category | null }[] | undefined;

export function parseTags(value: unknown): readonly string[] | undefined {
  const parsed = tags.safeParse(value);
  if (!parsed.success) return undefined;
  // A scope only colors the tags in it, and is none.
  const names = (parsed.data ?? []).filter(({ kind }) => kind !== 'scope').map(({ name }) => name);
  return unique(names.filter(isTag)).toSorted((one, other) => (one < other ? -1 : 1));
}

export interface TorrentAnswer extends GardarrTorrent {
  readonly hash: string;
  readonly wasCreated: boolean;
}

/** Leaves the magnet link behind, which may have a passkey of a tracker. */
export function parseTorrent(value: unknown): TorrentAnswer | undefined {
  const parsed = torrent.safeParse(value);
  if (!parsed.success) return undefined;
  const { hash, category, tags: found, was_created: wasCreated = false } = parsed.data;
  return { hash: hash.toLowerCase(), category, tags: found, wasCreated };
}
