import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '@trickstarr/sdk';
import type { PresetStorage, StoredPresets } from '../../application/gardarr/ports.js';
import { GardarrError, readPresets, type GardarrPreset } from '../../domain/gardarr.js';
import { PluginManagementError } from '../../domain/managed-plugin.js';
import { errno, replaceFile, storeFailure, syncDirectory } from '../plugin-store/files.js';
import type { Ownership } from '../plugin-store/ownership.js';
import { FileProblem, readCanonicalFile } from '../plugins/confined-file.js';

export const PRESETS_FILE = 'gardarr-presets.json';
export const EARLIER_FILE = 'gardarr-presets.previous.json';
export const DAMAGED_FILE = 'gardarr-presets.damaged.json';
const TEMPORARY = /^\.gardarr-presets\..+\.tmp$/;
export const PRESETS_SCHEMA_VERSION = 1;
export const MAX_PRESETS_BYTES = 256 * 1024;
/** Changes that may wait for each other. */
const MAX_PENDING = 16;
const NO_FILE = 'none';
/** For a file that is replaced just while it is opened. */
const READ_ATTEMPTS = 5;

export interface PresetFileOptions {
  /** The canonical data directory. */
  readonly root: string;
  /** The right to change it. The plugin store has the same one. */
  readonly ownership: Ownership | undefined;
  readonly readOnly?: PresetStorage['readOnly'];
  readonly logger: Logger;
}

type Content = Pick<StoredPresets, 'condition' | 'presets'>;

function parse(bytes: Buffer): Content {
  const nothing = (condition: 'damaged' | 'unsupported'): Content => ({ condition, presets: [] });
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return nothing('damaged');
  }
  if (typeof value !== 'object' || value === null) return nothing('damaged');
  const { schemaVersion, presets, ...rest } = value as Record<string, unknown>;
  if (Number.isInteger(schemaVersion) && (schemaVersion as number) > PRESETS_SCHEMA_VERSION) {
    return nothing('unsupported');
  }
  const read = readPresets(presets);
  return schemaVersion !== PRESETS_SCHEMA_VERSION ||
    read === undefined ||
    Object.keys(rest).length > 0
    ? nothing('damaged')
    : { condition: 'ready', presets: read };
}

const serialize = (presets: readonly GardarrPreset[]): Buffer =>
  Buffer.from(`${JSON.stringify({ schemaVersion: PRESETS_SCHEMA_VERSION, presets }, null, 2)}\n`);

/**
 * Keeps the presets in one file of the data directory, beside the plugin store and apart from it. A file that cannot be
 * read is never overwritten: the operator decides what happens to it (ADR 041).
 */
export function createPresetFile(options: PresetFileOptions): PresetStorage {
  const { root, ownership, logger } = options;
  const readOnly = options.readOnly ?? (ownership === undefined ? 'unavailable' : undefined);
  const at = (name: string): string => join(root, name);
  /** Of this server alone, so that one that has lost the directory cannot touch what its successor writes. */
  const temporary = `.gardarr-presets.${randomUUID()}.tmp`;

  /** The bytes, `undefined` if there is no file, or `null` if it is not one that may be read. */
  async function load(name: string): Promise<Buffer | null | undefined> {
    for (let attempts = READ_ATTEMPTS; ; attempts -= 1) {
      try {
        return await readCanonicalFile(at(name), 'the file', MAX_PRESETS_BYTES);
      } catch (error) {
        if (!(error instanceof FileProblem)) throw error;
        if (error.code === 'NOT_FOUND') return undefined;
        if (error.code !== 'UNSAFE_PATH' || attempts <= 1) return null;
      }
    }
  }

  /** Tells a file that cannot be read from the next one. */
  async function identityOf(name: string): Promise<string> {
    const found = await lstat(at(name), { bigint: true }).catch(() => undefined);
    return found === undefined
      ? 'unreadable'
      : ['unreadable', found.ino, found.size, found.mtimeNs, found.ctimeNs].join(' ');
  }

  async function inspect(): Promise<{ stored: StoredPresets; bytes?: Buffer; earlier?: Buffer }> {
    const bytes = await load(PRESETS_FILE);
    const copy = (await load(EARLIER_FILE)) ?? undefined;
    const before = copy === undefined ? undefined : parse(copy);
    const usable = before?.condition === 'ready' ? before.presets : undefined;
    const content: Content =
      bytes === undefined
        ? { condition: usable === undefined ? 'ready' : 'missing', presets: [] }
        : bytes === null
          ? { condition: 'damaged', presets: [] }
          : parse(bytes);
    const revision =
      bytes === undefined
        ? NO_FILE
        : createHash('sha256')
            .update(bytes ?? (await identityOf(PRESETS_FILE)))
            .digest('hex');
    return {
      stored: {
        ...content,
        revision,
        ...(usable === undefined ? {} : { earlier: usable.length }),
      },
      ...(bytes === undefined || bytes === null ? {} : { bytes }),
      ...(usable === undefined || copy === undefined ? {} : { earlier: copy }),
    };
  }

  function owner(): Ownership {
    if (ownership !== undefined && readOnly === undefined) return ownership;
    throw new GardarrError('PRESETS_READ_ONLY', 'The presets cannot be changed on this server');
  }

  async function write(name: string, bytes: Buffer): Promise<void> {
    owner().assertHeld();
    // Of changes that were interrupted. Nobody else has one, because this server has the lock.
    const left = (await readdir(root)).filter((entry) => TEMPORARY.test(entry));
    await Promise.all(left.map((entry) => rm(at(entry), { recursive: true, force: true })));
    await replaceFile(at(name), at(temporary), bytes, () => {
      owner().assertHeld();
    });
    await syncDirectory(root);
  }

  let closed = false;
  let pending = 0;
  let last: Promise<unknown> = Promise.resolve();
  async function exclusive(work: () => Promise<void>): Promise<StoredPresets> {
    owner();
    if (closed || pending >= MAX_PENDING) {
      throw new GardarrError('GARDARR_BUSY', 'Too many changes are waiting', {
        retryAfterMs: 1000,
      });
    }
    pending += 1;
    const run = last.then(async () => {
      try {
        await work();
      } catch (error) {
        const failure = storeFailure(error);
        if (!(failure instanceof PluginManagementError)) throw failure;
        logger.error('the presets could not be written', { reason: failure.reason });
        throw new GardarrError('PRESETS_READ_ONLY', 'The presets could not be written');
      }
      return (await inspect()).stored;
    });
    last = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      pending -= 1;
    }
  }

  function assertSeen({ revision }: StoredPresets, seen: string): void {
    if (revision === seen) return;
    throw new GardarrError('PRESETS_CHANGED', 'The presets were changed in the meantime');
  }

  return Object.freeze<PresetStorage>({
    ...(readOnly === undefined ? {} : { readOnly }),
    read: async () => (await inspect()).stored,

    replace: (presets, revision) =>
      exclusive(async () => {
        const { stored, bytes } = await inspect();
        assertSeen(stored, revision);
        if (stored.condition !== 'ready') {
          throw new GardarrError('PRESETS_UNREADABLE', 'The presets cannot be read');
        }
        const next = serialize(presets);
        if (next.length > MAX_PRESETS_BYTES) {
          throw new GardarrError('PRESET_LIMIT_REACHED', 'The presets take too much space');
        }
        if (bytes !== undefined) await write(EARLIER_FILE, bytes);
        await write(PRESETS_FILE, next);
      }),

    recover: (from, revision) =>
      exclusive(async () => {
        const { stored, earlier } = await inspect();
        assertSeen(stored, revision);
        if (stored.condition !== 'damaged' && stored.condition !== 'missing') {
          throw new GardarrError('PRESETS_UNREADABLE', 'There is nothing to recover from');
        }
        if (from === 'earlier' && earlier === undefined) {
          throw new GardarrError('PRESETS_UNREADABLE', 'There is no earlier copy');
        }
        if (stored.condition === 'damaged') {
          owner().assertHeld();
          await rm(at(DAMAGED_FILE), { recursive: true, force: true });
          await rename(at(PRESETS_FILE), at(DAMAGED_FILE)).catch((error: unknown) => {
            if (errno(error) !== 'ENOENT') throw error;
          });
        }
        await write(
          PRESETS_FILE,
          from === 'earlier' && earlier !== undefined ? earlier : serialize([]),
        );
      }),

    async close() {
      closed = true;
      await last;
    },
  });
}
