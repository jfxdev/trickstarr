import type { GardarrCategory, GardarrNode, GardarrPreset } from '../../domain/gardarr.js';

/**
 * Everything that Trickstarr can do with Gardarr. There is no way to change or remove what is there, and none to send a
 * request of one's own (ADR 041).
 */
export interface Gardarr {
  nodes(): Promise<readonly GardarrNode[]>;
  categories(): Promise<readonly GardarrCategory[]>;
  /** Expensive: Gardarr reads every torrent of every node for it. */
  tags(): Promise<readonly string[]>;
  /** Ends what is running. */
  close(): void;
}

/** Names one state of the presets, so that nobody overwrites what they have not seen. */
export type PresetsRevision = string;

export type PresetsCondition =
  | 'ready'
  /** There is a file, but it makes no sense. */
  | 'damaged'
  /** The file is gone, and there is an earlier copy. */
  | 'missing'
  /** Written by a newer version. */
  | 'unsupported';

export interface StoredPresets {
  readonly condition: PresetsCondition;
  readonly revision: PresetsRevision;
  /** Empty unless the condition is `ready`. */
  readonly presets: readonly GardarrPreset[];
  /** How many presets the earlier copy has. Absent if there is none that can be read. */
  readonly earlier?: number;
}

export interface PresetStorage {
  /** Why nothing can be changed. Absent if it can. */
  readonly readOnly?: 'unsupported' | 'busy' | 'unavailable';
  read(): Promise<StoredPresets>;
  /** Replaces all of them if nobody else has done so since `revision`. */
  replace(presets: readonly GardarrPreset[], revision: PresetsRevision): Promise<StoredPresets>;
  /** Puts a damaged file aside, and goes on with the earlier copy or with nothing. */
  recover(from: 'earlier' | 'nothing', revision: PresetsRevision): Promise<StoredPresets>;
  close(): Promise<void>;
}
