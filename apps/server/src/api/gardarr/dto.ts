import { CATEGORIES } from '@trickstarr/sdk';
import { z } from 'zod';
import { PRESET_LIMITS } from '../../domain/gardarr.js';
import { MAX_REFERENCE_LENGTH } from '../../application/resolution/reference.js';
import { jsonSchemaOf } from '../schema.js';

// Only the web UI uses this, and it ships in the same image. So it is no public contract, like the rest of `/ui/api`.

const { nameLength, tagLength, directoryLength, referenceLength, tags: maxTags } = PRESET_LIMITS;
const mediaType = z.enum(CATEGORIES).nullable();
const nodeId = z.string().length(36);
const infoHash = z.string().length(40);
const tags = z.array(z.string().min(1).max(tagLength)).max(maxTags);
const directory = z.string().min(1).max(directoryLength).nullable();
const revision = z.string().min(1).max(64);

const optionsResponse = z.object({
  nodes: z.array(z.object({ id: z.string(), name: z.string(), active: z.boolean() })),
  categories: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      defaultTags: z.array(z.string()),
      defaultDirectories: z.array(z.string()),
      preferredNodeId: z.string().nullable(),
      mediaType,
    }),
  ),
});
export type GardarrOptionsDto = z.output<typeof optionsResponse>;

const tagsResponse = z.object({ tags: z.array(z.string()) });
export type GardarrTagsDto = z.output<typeof tagsResponse>;

const reference = z.strictObject({
  id: z.string().min(1).max(referenceLength),
  /** As it was when the preset was saved. */
  name: z.string().min(1).max(referenceLength),
});
const preset = z.strictObject({
  id: nodeId,
  name: z.string().min(1).max(nameLength),
  mediaType,
  node: reference,
  category: reference,
  tags,
  directory,
});
export type GardarrPresetDto = z.output<typeof preset>;

const presetsResponse = z.object({
  condition: z.enum(['ready', 'damaged', 'missing', 'unsupported']),
  /** To be sent with the next change. */
  revision: z.string(),
  readOnly: z.enum(['unsupported', 'busy', 'unavailable']).nullable(),
  /** How many presets the earlier copy has. */
  earlier: z.int().min(0).nullable(),
  presets: z.array(preset),
});
export type GardarrPresetsDto = z.output<typeof presetsResponse>;

const draft = z.strictObject({
  name: z.string().min(1).max(nameLength),
  mediaType,
  nodeId,
  categoryId: z.string().min(1).max(referenceLength),
  tags,
  directory,
});
export type GardarrPresetDraftDto = z.output<typeof draft>;

const presetRequest = z.strictObject({ revision, preset: draft });
export type GardarrPresetRequestDto = z.output<typeof presetRequest>;

const removalQuery = z.strictObject({ revision });
export type GardarrPresetRemovalDto = z.output<typeof removalQuery>;

const importRequest = z.strictObject({
  revision,
  presets: z.array(preset).max(PRESET_LIMITS.presets),
});
export type GardarrPresetImportDto = z.output<typeof importRequest>;

const recoveryRequest = z.strictObject({ revision, from: z.enum(['earlier', 'nothing']) });
export type GardarrPresetRecoveryDto = z.output<typeof recoveryRequest>;

const sendRequest = z.strictObject({
  releaseId: z.string().min(1).max(MAX_REFERENCE_LENGTH),
  /** That of v1 which the page shows. There is no field for a magnet link. */
  infoHash,
  nodeId,
  categoryId: z.string().min(1).max(referenceLength),
  tags,
  directory,
  allowSecondCopy: z.boolean(),
});
export type GardarrSendRequestDto = z.output<typeof sendRequest>;

const checkRequest = z.strictObject({ nodeId, infoHash });
export type GardarrCheckRequestDto = z.output<typeof checkRequest>;

const sendResponse = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('sent'),
    missingTags: z.array(z.string()),
    otherCategory: z.boolean(),
  }),
  z.object({ status: z.literal('already-there') }),
  z.object({
    status: z.literal('needs-confirmation'),
    foundOn: z.array(z.string()),
    unchecked: z.array(z.string()),
  }),
  z.object({ status: z.literal('uncertain'), retryAfterMs: z.int().min(0) }),
]);
export type GardarrSendResponseDto = z.output<typeof sendResponse>;

export const GARDARR_SCHEMAS = Object.freeze({
  options: jsonSchemaOf(optionsResponse),
  tags: jsonSchemaOf(tagsResponse),
  presets: jsonSchemaOf(presetsResponse),
  presetRequest: jsonSchemaOf(presetRequest),
  removalQuery: jsonSchemaOf(removalQuery),
  importRequest: jsonSchemaOf(importRequest),
  recoveryRequest: jsonSchemaOf(recoveryRequest),
  sendRequest: jsonSchemaOf(sendRequest),
  checkRequest: jsonSchemaOf(checkRequest),
  sendResponse: jsonSchemaOf(sendResponse),
});
