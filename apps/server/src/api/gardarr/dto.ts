import { CATEGORIES } from '@trickstarr/sdk';
import { z } from 'zod';
import { jsonSchemaOf } from '../schema.js';

// Only the web UI uses this, and it ships in the same image. So it is no public contract, like the rest of `/ui/api`.

const mediaType = z.enum(CATEGORIES).nullable();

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

export const GARDARR_SCHEMAS = Object.freeze({
  options: jsonSchemaOf(optionsResponse),
  tags: jsonSchemaOf(tagsResponse),
});
