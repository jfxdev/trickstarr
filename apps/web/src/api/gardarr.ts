import type {
  GardarrOptionsDto,
  GardarrPresetDraftDto,
  GardarrPresetDto,
  GardarrPresetsDto,
  GardarrTagsDto,
} from '@trickstarr/server/contract';
import { request } from './client.js';

export type Options = GardarrOptionsDto;
export type Preset = GardarrPresetDto;
export type Presets = GardarrPresetsDto;
export type PresetDraft = GardarrPresetDraftDto;

export const fetchOptions = (signal?: AbortSignal) =>
  request<Options>('gardarr/options', { signal });

/** Expensive for Gardarr, so only when somebody wants to see them. */
export const fetchTags = async (signal?: AbortSignal): Promise<readonly string[]> =>
  (await request<GardarrTagsDto>('gardarr/tags', { signal })).tags;

export const fetchPresets = (signal?: AbortSignal) =>
  request<Presets>('gardarr/presets', { signal });

// Every change names the state that the operator has seen, and brings the next one.
const post = (path: string, body: object) =>
  request<Presets>(`gardarr/presets${path}`, { method: 'POST', body });
const at = (id: string): string => `/${encodeURIComponent(id)}`;

export const createPreset = (preset: PresetDraft, revision: string) =>
  post('', { revision, preset });
export const updatePreset = (id: string, preset: PresetDraft, revision: string) =>
  post(`${at(id)}/update`, { revision, preset });
export const removePreset = (id: string, revision: string) =>
  request<Presets>(`gardarr/presets${at(id)}?revision=${encodeURIComponent(revision)}`, {
    method: 'DELETE',
  });
/** Of a file that the operator has chosen. The server checks it. */
export const importPresets = (presets: readonly unknown[], revision: string) =>
  post('/import', { revision, presets });
export const recoverPresets = (from: 'earlier' | 'nothing', revision: string) =>
  post('/recover', { revision, from });
