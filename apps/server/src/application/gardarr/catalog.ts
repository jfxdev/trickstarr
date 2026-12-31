import type { Clock } from '@trickstarr/sdk';
import type { GardarrCategory, GardarrNode } from '../../domain/gardarr.js';
import type { Gardarr } from './ports.js';

export interface GardarrOptions {
  readonly nodes: readonly GardarrNode[];
  readonly categories: readonly GardarrCategory[];
}

/** What can be chosen. */
export interface GardarrCatalog {
  options(): Promise<GardarrOptions>;
  /** Names of tags, at most a few minutes old. */
  tags(): Promise<readonly string[]>;
}

/** Gardarr reads all torrents of all nodes for its list of tags. */
export const TAGS_TTL_MS = 5 * 60_000;

/** Everybody who asks while a request is running gets its answer. */
function shared<T>(work: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  return () => {
    running ??= work().finally(() => {
      running = undefined;
    });
    return running;
  };
}

export function createGardarrCatalog(
  gardarr: Pick<Gardarr, 'nodes' | 'categories' | 'tags'>,
  clock: Clock,
): GardarrCatalog {
  let known: { readonly tags: readonly string[]; readonly until: number } | undefined;
  const loadTags = shared(async () => {
    const tags = await gardarr.tags();
    known = { tags, until: clock.now() + TAGS_TTL_MS };
    return tags;
  });
  return Object.freeze<GardarrCatalog>({
    options: shared(async () => {
      // One after the other, so that a token that is refused is presented once.
      const nodes = await gardarr.nodes();
      return { nodes, categories: await gardarr.categories() };
    }),
    tags: () =>
      known !== undefined && clock.now() < known.until ? Promise.resolve(known.tags) : loadTags(),
  });
}
