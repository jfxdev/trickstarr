import type { Preset } from '../api/gardarr.js';

const SCHEMA_VERSION = 1;
const MAX_BYTES = 256 * 1024;

/** The same format as that of the file on the server. Holds no secret. */
export const exportOf = (presets: readonly Preset[]): Blob =>
  new Blob([`${JSON.stringify({ schemaVersion: SCHEMA_VERSION, presets }, null, 2)}\n`], {
    type: 'application/json',
  });

export interface Imported {
  readonly presets: readonly unknown[];
  /** To be shown before anything happens. */
  readonly names: readonly string[];
}

const nameOf = (value: unknown): string =>
  typeof value === 'object' && value !== null && 'name' in value && typeof value.name === 'string'
    ? value.name.slice(0, 100)
    : 'without a name';

/** Reads as much of an export as it takes to show it. The server checks the rest. */
export async function readExport(file: File): Promise<Imported | undefined> {
  if (file.size > MAX_BYTES) return undefined;
  try {
    const value = JSON.parse(await file.text()) as Record<string, unknown> | null;
    const presets = value?.['presets'];
    if (value?.['schemaVersion'] !== SCHEMA_VERSION || !Array.isArray(presets)) return undefined;
    return { presets, names: presets.map(nameOf) };
  } catch {
    return undefined;
  }
}
