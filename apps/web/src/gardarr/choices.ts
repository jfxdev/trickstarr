import type { Options, Preset, PresetDraft } from '../api/gardarr.js';
import type { Category } from '../api/endpoints.js';

/** What the operator edits. Tags are one text, because Gardarr allows no comma in them. */
export interface Choices {
  nodeId: string;
  categoryId: string;
  tags: string;
  directory: string;
}
export type Field = keyof Choices | 'name';

type Reference = Preset['node'];
/** A node or category in a list. */
export interface Choice extends Reference {
  readonly note?: string;
}

const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 64;

export const tagsOf = (text: string): string[] => [
  ...new Set(
    text
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag !== ''),
  ),
];
export const textOf = (tags: readonly string[]): string => tags.join(', ');

/** An empty form. If there is only one node, nobody has to choose it. */
export const emptyChoices = (options?: Options): Choices => ({
  nodeId: options?.nodes.length === 1 ? (options.nodes[0]?.id ?? '') : '',
  categoryId: '',
  tags: '',
  directory: '',
});

export const choicesOf = ({ node, category, tags, directory }: Preset): Choices => ({
  nodeId: node.id,
  categoryId: category.id,
  tags: textOf(tags),
  directory: directory ?? '',
});

/** As the server takes them. */
export const readChoices = ({
  nodeId,
  categoryId,
  tags,
  directory,
}: Choices): Pick<PresetDraft, 'nodeId' | 'categoryId' | 'tags' | 'directory'> => ({
  nodeId,
  categoryId,
  tags: tagsOf(tags),
  directory: directory.trim() === '' ? null : directory.trim(),
});

/** What to say beside a field. The server has the last word. */
export function issuesOf(choices: Choices): Partial<Record<Field, string>> {
  const tags = tagsOf(choices.tags);
  const directory = choices.directory.trim();
  return {
    ...(choices.nodeId === '' ? { nodeId: 'Required' } : {}),
    ...(choices.categoryId === '' ? { categoryId: 'Required' } : {}),
    ...(tags.length > MAX_TAGS
      ? { tags: `At most ${String(MAX_TAGS)} tags` }
      : tags.some((tag) => tag.length > MAX_TAG_LENGTH)
        ? { tags: `At most ${String(MAX_TAG_LENGTH)} characters for each tag` }
        : {}),
    ...(directory === '' ||
    (directory.startsWith('/') && !directory.split('/').some((part) => /^\.\.?$/.test(part)))
      ? {}
      : { directory: 'An absolute path, such as /downloads/movies' }),
  };
}

/** What Gardarr has, and what the preset refers to if Gardarr does not have it any more. */
export function offer(
  known: readonly (Reference & { readonly active?: boolean })[] | undefined,
  current: Reference | undefined,
): readonly Choice[] {
  const choices = (known ?? []).map(({ id, name, active }) => ({
    id,
    name,
    ...(active === false ? { note: 'away' } : {}),
  }));
  return current === undefined || choices.some(({ id }) => id === current.id)
    ? choices
    : [...choices, known === undefined ? current : { ...current, note: 'gone' }];
}

/** What a preset refers to although Gardarr does not have it any more. */
export function missingFrom({ node, category }: Preset, options: Options): readonly string[] {
  return [
    ...(options.nodes.some(({ id }) => id === node.id) ? [] : [`node ${node.name}`]),
    ...(options.categories.some(({ id }) => id === category.id)
      ? []
      : [`category ${category.name}`]),
  ];
}

export interface PresetGroups {
  readonly fitting: readonly Preset[];
  readonly general: readonly Preset[];
  readonly others: readonly Preset[];
}

/** Those for the kind of the release come first, but all can be chosen. */
export const groupFor = (presets: readonly Preset[], category: Category): PresetGroups => ({
  fitting: presets.filter(({ mediaType }) => mediaType === category),
  general: presets.filter(({ mediaType }) => mediaType === null),
  others: presets.filter(({ mediaType }) => mediaType !== null && mediaType !== category),
});

/** The only one that fits, or none, because then somebody has to choose. */
export function obviousOf({ fitting, general }: PresetGroups): Preset | undefined {
  const candidates = [...fitting, ...general];
  return candidates.length === 1 ? candidates[0] : undefined;
}

const QUALITIES: readonly (readonly [name: string, pattern: RegExp])[] = [
  ['2160p', /\b(2160p|4k|uhd)\b/i],
  ['1080p', /\b1080p\b/i],
  ['720p', /\b720p\b/i],
  ['480p', /\b480p\b/i],
];
const qualitiesIn = (text: string): readonly string[] =>
  QUALITIES.flatMap(([name, pattern]) => (pattern.test(text) ? [name] : []));

/** A hint for the operator, from words. Decides nothing. */
export function qualityConflict(
  preset: Preset,
  quality: unknown,
): { readonly preset: string; readonly release: string } | undefined {
  const [release] = typeof quality === 'string' ? qualitiesIn(quality) : [];
  const wanted = qualitiesIn([preset.name, preset.directory, ...preset.tags].join(' '));
  return release === undefined || wanted.length === 0 || wanted.includes(release)
    ? undefined
    : { preset: wanted.join(' or '), release };
}
