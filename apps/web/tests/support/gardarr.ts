import type { Options, Preset, Presets } from '../../src/api/gardarr.js';

// Complete answers of a synthetic Gardarr, so that a test names only what it is about.

const uuid = (digit: number): string => `${String(digit).repeat(8)}-0000-4000-8000-000000000000`;
export const ATTIC = { id: uuid(1), name: 'attic' };
export const CELLAR = { id: uuid(2), name: 'cellar' };
export const MOVIES = { id: 'c-movies', name: 'Movies' };
export const SERIES = { id: 'c-series', name: 'series' };

export const options = (more: Partial<Options> = {}): Options => ({
  nodes: [
    { ...ATTIC, active: true },
    { ...CELLAR, active: true },
  ],
  categories: [
    {
      ...MOVIES,
      defaultTags: ['trickstarr', 'movie'],
      defaultDirectories: ['/downloads/movies'],
      preferredNodeId: ATTIC.id,
      mediaType: 'movie',
    },
    {
      ...SERIES,
      defaultTags: [],
      defaultDirectories: [],
      preferredNodeId: null,
      mediaType: 'series',
    },
  ],
  ...more,
});

let ids = 2;
export const preset = (name: string, more: Partial<Preset> = {}): Preset => ({
  id: uuid((ids = ids >= 9 ? 3 : ids + 1)),
  name,
  mediaType: 'movie',
  node: ATTIC,
  category: MOVIES,
  tags: ['trickstarr'],
  directory: null,
  ...more,
});

export const presets = (list: readonly Preset[] = [], more: Partial<Presets> = {}): Presets => ({
  condition: 'ready',
  revision: 'r1',
  readOnly: null,
  earlier: null,
  presets: [...list],
  ...more,
});
