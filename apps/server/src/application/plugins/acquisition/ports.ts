import type { PluginProvenance } from '../../../domain/managed-plugin.js';
import type {
  ArchiveDigest,
  ArtifactSelection,
  PackageSelection,
} from '../../../domain/plugin-acquisition.js';
import type { PluginPackage } from '../plugin-store.js';

export interface AcquisitionCall {
  readonly signal: AbortSignal;
  /** Epoch milliseconds. */
  readonly deadline: number;
}

/** Digests of an archive as it arrived. */
export interface ArchiveDigests {
  readonly sha256: string;
  readonly sha512: string;
}

/** An archive as a source delivered it. Nothing about it has been checked yet. */
export interface AcquiredArchive {
  readonly bytes: Uint8Array;
  /** What the source says the archive should be. Absent if it says nothing. */
  readonly published: ArchiveDigest | undefined;
  /** The record for the installed version, once the digests are known. */
  provenance(digests: ArchiveDigests): PluginProvenance;
}

/**
 * Gets the bytes of one kind of selection. Neither unpacks, checks nor stores them. Rejects with
 * `PluginAcquisitionError`.
 */
export interface ArtifactSource<S extends ArtifactSelection = ArtifactSelection> {
  acquire(selection: S, call: AcquisitionCall): Promise<AcquiredArchive>;
}

/** A version as a registry describes it. */
export interface PublishedVersion {
  /** Exact, and could be selected. */
  readonly version: string;
  /** `sha512-…`. Absent if there is not exactly one, so that the version cannot be installed. */
  readonly integrity: string | undefined;
}

export interface PublishedPackage {
  /** Host name of the registry, as an installed version records it. */
  readonly host: string;
  /** In no particular order. */
  readonly versions: readonly PublishedVersion[];
}

/** Reads what private registries say about one package. Rejects with `PluginAcquisitionError`. */
export interface PackageSource {
  describe(selection: PackageSelection, call: AcquisitionCall): Promise<PublishedPackage>;
}

/** One source for every kind of selection. */
export type ArtifactSources = {
  readonly [T in ArtifactSelection['type']]: ArtifactSource<
    Extract<ArtifactSelection, { readonly type: T }>
  >;
} & {
  readonly packages: PackageSource;
  /** Ends what is still being downloaded. */
  close(): Promise<void>;
};

export interface UnpackedArchive {
  readonly files: PluginPackage;
  /** Files and directories in the archive, used or not. */
  readonly entries: number;
  readonly unpackedBytes: number;
}

/** Finds the plugin in an archive, in memory. Writes nothing and runs nothing. */
export interface ArchiveReader {
  read(archive: Uint8Array, signal: AbortSignal): Promise<UnpackedArchive>;
}
