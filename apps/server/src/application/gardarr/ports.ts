import type {
  GardarrCategory,
  GardarrNode,
  GardarrPreset,
  GardarrTorrent,
} from '../../domain/gardarr.js';

/** What is to be added. The magnet link is checked by whoever adds it, whatever was checked before. */
export interface NewTorrent {
  readonly magnet: string;
  /** Info hash of v1 that the magnet link has to name. */
  readonly infoHash: string;
  /** As Gardarr spells it. */
  readonly category: string;
  readonly tags: readonly string[];
  /** Absent: Gardarr decides. */
  readonly directory: string | null;
}

/** Whether Gardarr has taken it, or nobody knows. A refusal is an error. */
export type Addition =
  | { readonly status: 'added' | 'known'; readonly torrent: GardarrTorrent }
  | { readonly status: 'unknown' };

/**
 * Everything that Trickstarr can do with Gardarr. There is no way to change or remove what is there, and none to send a
 * request of one's own (ADR 041).
 */
export interface Gardarr {
  nodes(): Promise<readonly GardarrNode[]>;
  categories(): Promise<readonly GardarrCategory[]>;
  /** Expensive: Gardarr reads every torrent of every node for it. */
  tags(): Promise<readonly string[]>;
  /** Looks for a torrent on one node. The node has to be one of `nodes`. */
  find(nodeId: string, infoHash: string): Promise<GardarrTorrent | undefined>;
  /** Sends one request and never repeats it. Refuses anything but a magnet link for that hash. */
  add(nodeId: string, torrent: NewTorrent): Promise<Addition>;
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
