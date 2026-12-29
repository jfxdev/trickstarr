import { AppError } from './errors.js';

export type PluginStoreMode = 'managed' | 'declarative';

/** Identifies the content of a plugin. Lowercase hexadecimal SHA-256 digests. */
export interface PluginDigests {
  readonly manifestSha256: string;
  readonly artifactSha256: string;
}

/** One text that names the content of a plugin. */
export const implementationOf = ({ manifestSha256, artifactSha256 }: PluginDigests): string =>
  `${manifestSha256}:${artifactSha256}`;

/**
 * Where an installed version came from. A record for the operator, never used to fetch anything.
 * It names a source without a URL, so there is no place for a credential or a signed link.
 */
export type PluginProvenance =
  | { readonly type: 'local' }
  | {
      readonly type: 'npm';
      /** Host name of the registry. */
      readonly registry: string;
      readonly package: string;
      readonly version: string;
      /** Subresource integrity of the package, `sha512-…`. */
      readonly integrity: string;
    }
  | {
      readonly type: 'github';
      /** `owner/name` */
      readonly repository: string;
      readonly tag: string;
      readonly asset: string;
      readonly assetSha256: string;
    };

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** A name with a dot, and no address. Unlike a source of a provider, it may be one of a private network. */
export const isRegistryHost = (host: string): boolean =>
  HOST.test(host) && /\.[a-z][^.]*$/.test(host);

const PROVENANCE_FIELDS: Readonly<Record<string, Readonly<Record<string, RegExp>>>> = {
  local: {},
  npm: {
    registry: HOST,
    package: /^(?=.{1,214}$)(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/,
    version: /^\d[0-9A-Za-z.+-]{0,127}$/,
    integrity: /^sha512-[A-Za-z0-9+/]{86}==$/,
  },
  github: {
    repository: /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/,
    tag: /^[A-Za-z0-9][A-Za-z0-9._/+-]{0,127}$/,
    asset: /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/,
    assetSha256: /^[0-9a-f]{64}$/,
  },
};

/** Accepts exactly the documented fields. Anything else might carry something sensitive. */
export function isPluginProvenance(value: unknown): value is PluginProvenance {
  if (typeof value !== 'object' || value === null) return false;
  // A copy has only what will be written: own fields, not inherited ones or accessors of a class.
  const { type, ...rest } = { ...value } as Record<string, unknown>;
  if (typeof type !== 'string' || !Object.hasOwn(PROVENANCE_FIELDS, type)) return false;
  const fields = Object.entries(PROVENANCE_FIELDS[type] ?? {});
  return (
    Object.keys(rest).length === fields.length &&
    fields.every(([name, pattern]) => {
      const field = rest[name];
      return typeof field === 'string' && pattern.test(field);
    })
  );
}

/** One immutable version in the artifact store. */
export interface InstalledVersion extends PluginDigests {
  readonly version: string;
  /** Number of the change that stored the files. Part of the place where they are. */
  readonly generation: number;
  /** SDK range the manifest declares. */
  readonly sdk: string;
  readonly manifestBytes: number;
  readonly artifactBytes: number;
  readonly source: PluginProvenance;
  /** ISO 8601, UTC. */
  readonly installedAt: string;
}

/** What the operator wants of one plugin. Says nothing about what is running. */
export interface ManagedPlugin {
  /** Provider ID, as the manifest declares it. */
  readonly id: string;
  /** Whether the desired version is to run. */
  readonly enabled: boolean;
  readonly desiredVersion: string;
  /** The version to go back to: verified earlier, and still in the store. */
  readonly previousVersion: string | null;
  readonly versions: readonly InstalledVersion[];
}

/** Desired state of the whole store. */
export interface PluginState {
  readonly plugins: readonly ManagedPlugin[];
}

/** A version whose code runs. */
export interface ActivePlugin extends PluginDigests {
  readonly id: string;
  readonly version: string;
}

/** Why a plugin does not run although it should. Says nothing that comes from the plugin. */
export const PLUGIN_FAILURE_CODES = [
  /** It is for another SDK than the one of this server, so its code is not run. */
  'SDK_INCOMPATIBLE',
  /** Its files are gone, or are not the ones that were approved. */
  'FILES_INVALID',
  /** The configuration that the server has read does not fit its manifest. */
  'CONFIG_INVALID',
  /** The operating system did not start a process. */
  'PROCESS_FAILED',
  /** It threw while it was loaded, or its process ended meanwhile. */
  'IMPORT_FAILED',
  /** It was not ready in time. */
  'START_TIMEOUT',
  /** It is no provider, or its code declares another manifest than its file. */
  'PLUGIN_INVALID',
  /** Its process has ended by itself. */
  'CRASHED',
  /** It used more memory than it may, or was killed, which is what the kernel does then. */
  'OUT_OF_MEMORY',
  /** It did not answer, as in a loop that never yields. */
  'UNRESPONSIVE',
  /** It sent something that is not allowed, or too much. */
  'PROTOCOL_VIOLATION',
] as const;
export type PluginFailureCode = (typeof PLUGIN_FAILURE_CODES)[number];

/**
 * What the operator wants of a plugin and what this process does with it, in one word. Derived from
 * both whenever it is asked for, and never stored. See ADR 035.
 */
export type PluginLifecycleState =
  /** Off, and nothing runs. */
  | 'disabled'
  /** Nothing serves yet: it is being started, or started again after a failure, or will run after safe mode. */
  | 'activation-pending'
  /** The desired version runs and serves. */
  | 'active'
  /** Another version than the desired one serves, because that is being started or could not be. */
  | 'version-pending'
  /** Off, but finishing the calls that were running. */
  | 'draining'
  /** Nothing serves, and nothing is tried any more without a command. */
  | 'failed';

export type PluginManagementReason =
  | 'PLUGINS_DECLARATIVE'
  /** The data directory or something in it cannot be used. */
  | 'STORE_UNAVAILABLE'
  /** It cannot be made sure that only one process uses the data directory. */
  | 'STORE_UNSUPPORTED'
  /** Another server uses the data directory, or this one has too many changes waiting or is stopping. */
  | 'STORE_BUSY'
  /** The data directory was replaced by another one while it was in use. Nothing was committed. */
  | 'LOCK_LOST'
  | 'LOCKFILE_INVALID'
  /** Written by a newer version, or for another way of managing plugins. */
  | 'LOCKFILE_UNSUPPORTED'
  /** There is a store, but the file that describes it is gone. */
  | 'LOCKFILE_MISSING'
  | 'BACKUP_INVALID'
  | 'PREFLIGHT_FAILED'
  | 'QUOTA_EXCEEDED'
  | 'DISK_FULL'
  | 'TOO_LARGE'
  | 'MANIFEST_INVALID'
  | 'SDK_INCOMPATIBLE'
  /** The files are not the ones the operator approved. */
  | 'DIGEST_MISMATCH'
  | 'NOT_APPROVED'
  | 'SOURCE_INVALID'
  /** What is in the store is missing or was changed. */
  | 'ARTIFACT_INVALID'
  | 'UNKNOWN_PLUGIN'
  | 'UNKNOWN_VERSION'
  /** The version is installed with other content. */
  | 'VERSION_CONFLICT'
  | 'VERSION_IN_USE'
  /** There is no version to go back to, or it is not the one that was named. */
  | 'ROLLBACK_UNAVAILABLE';

/** Raised by plugin management. Messages never contain a path, plugin content or a source URL. */
export class PluginManagementError extends AppError {
  readonly reason: PluginManagementReason;
  readonly pluginId: string | undefined;

  constructor(reason: PluginManagementReason, message: string, pluginId?: string) {
    super('PLUGIN_MANAGEMENT_FAILED', 'Plugin management failed', [
      `${pluginId ?? 'plugins'}: ${message} (${reason})`,
    ]);
    this.reason = reason;
    this.pluginId = pluginId;
  }
}
