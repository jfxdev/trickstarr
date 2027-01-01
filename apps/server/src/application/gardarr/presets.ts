import { sanitizeText } from '@trickstarr/sdk';
import {
  GardarrError,
  nameKey,
  PRESET_LIMITS,
  problemsOfChoices,
  problemsOfDescription,
  readPresets,
  type GardarrPreset,
  type NamedReference,
  type PresetDraft,
} from '../../domain/gardarr.js';
import type { GardarrCatalog } from './catalog.js';
import type { PresetsRevision, PresetStorage, StoredPresets } from './ports.js';

export interface GardarrPresets {
  /** Why nothing can be changed. Absent if it can. */
  readonly readOnly?: PresetStorage['readOnly'];
  list(): Promise<StoredPresets>;
  create(draft: PresetDraft, revision: PresetsRevision): Promise<StoredPresets>;
  update(id: string, draft: PresetDraft, revision: PresetsRevision): Promise<StoredPresets>;
  remove(id: string, revision: PresetsRevision): Promise<StoredPresets>;
  /** Replaces all of them with those of an export. */
  restore(presets: unknown, revision: PresetsRevision): Promise<StoredPresets>;
  recover(from: 'earlier' | 'nothing', revision: PresetsRevision): Promise<StoredPresets>;
}

export interface GardarrPresetsOptions {
  readonly storage: PresetStorage;
  readonly catalog: Pick<GardarrCatalog, 'options'>;
  readonly newId: () => string;
}

const byName = (one: GardarrPreset, other: GardarrPreset): number =>
  nameKey(one.name) < nameKey(other.name) ? -1 : 1;

/**
 * A name to show, whatever Gardarr calls it. The ID is what counts. Sanitized twice, because letters can combine once a
 * character between them is gone, and the file has to pass the same check when it is read.
 */
const referenceTo = ({ id, name }: NamedReference): NamedReference => ({
  id,
  name:
    sanitizeText(sanitizeText(name).replace(/\s+/g, ' '))
      .slice(0, PRESET_LIMITS.referenceLength)
      .trim() || id,
});

export function createGardarrPresets(options: GardarrPresetsOptions): GardarrPresets {
  const { storage, catalog, newId } = options;
  const { readOnly } = storage;

  function check(draft: PresetDraft): void {
    const fields = [...problemsOfDescription(draft), ...problemsOfChoices(draft)];
    if (fields.length > 0) {
      throw new GardarrError('PRESET_INVALID', 'The preset is not valid', { fields });
    }
  }

  /**
   * Names of node and category as they are now. What the preset already refers to stays without asking, so it can be
   * renamed while Gardarr is away or does not have it any more.
   */
  async function refer(
    { nodeId, categoryId }: PresetDraft,
    before?: GardarrPreset,
  ): Promise<Pick<GardarrPreset, 'node' | 'category'>> {
    if (before?.node.id === nodeId && before.category.id === categoryId) {
      return { node: before.node, category: before.category };
    }
    const { nodes, categories } = await catalog.options();
    const node =
      nodes.find(({ id }) => id === nodeId) ??
      (before?.node.id === nodeId ? before.node : undefined);
    const category =
      categories.find(({ id }) => id === categoryId) ??
      (before?.category.id === categoryId ? before.category : undefined);
    if (node === undefined) {
      throw new GardarrError('GARDARR_NODE_UNKNOWN', 'Gardarr does not have this node');
    }
    if (category === undefined) {
      throw new GardarrError('GARDARR_CATEGORY_UNKNOWN', 'Gardarr does not have this category');
    }
    return { node: referenceTo(node), category: referenceTo(category) };
  }

  /** The presets that the caller has seen, or a refusal. */
  async function current(revision: PresetsRevision): Promise<readonly GardarrPreset[]> {
    const stored = await storage.read();
    if (stored.condition !== 'ready') {
      throw new GardarrError('PRESETS_UNREADABLE', 'The presets cannot be read');
    }
    if (stored.revision !== revision) {
      throw new GardarrError('PRESETS_CHANGED', 'The presets were changed in the meantime');
    }
    return stored.presets;
  }

  function find(presets: readonly GardarrPreset[], id: string): GardarrPreset {
    const found = presets.find((preset) => preset.id === id);
    if (found === undefined) throw new GardarrError('PRESET_UNKNOWN', 'No such preset');
    return found;
  }

  async function put(
    others: readonly GardarrPreset[],
    preset: GardarrPreset,
    revision: PresetsRevision,
  ): Promise<StoredPresets> {
    if (others.some(({ name }) => nameKey(name) === nameKey(preset.name))) {
      throw new GardarrError('PRESET_NAME_TAKEN', 'Another preset has this name');
    }
    return storage.replace([...others, preset].toSorted(byName), revision);
  }

  const describe = ({ name, mediaType, tags, directory }: PresetDraft) => ({
    name,
    mediaType,
    tags: [...tags],
    directory,
  });

  return Object.freeze<GardarrPresets>({
    ...(readOnly === undefined ? {} : { readOnly }),
    list: () => storage.read(),

    async create(draft, revision) {
      check(draft);
      const presets = await current(revision);
      if (presets.length >= PRESET_LIMITS.presets) {
        throw new GardarrError('PRESET_LIMIT_REACHED', 'There are too many presets');
      }
      const preset = { id: newId(), ...describe(draft), ...(await refer(draft)) };
      return put(presets, preset, revision);
    },

    async update(id, draft, revision) {
      check(draft);
      const presets = await current(revision);
      const before = find(presets, id);
      const preset = { id, ...describe(draft), ...(await refer(draft, before)) };
      return put(
        presets.filter((other) => other !== before),
        preset,
        revision,
      );
    },

    async remove(id, revision) {
      const presets = await current(revision);
      const gone = find(presets, id);
      return storage.replace(
        presets.filter((preset) => preset !== gone),
        revision,
      );
    },

    async restore(value, revision) {
      const presets = readPresets(value);
      if (presets === undefined) {
        throw new GardarrError('PRESET_INVALID', 'These are no presets of Trickstarr');
      }
      await current(revision);
      return storage.replace(presets.toSorted(byName), revision);
    },

    recover: (from, revision) => storage.recover(from, revision),
  });
}
