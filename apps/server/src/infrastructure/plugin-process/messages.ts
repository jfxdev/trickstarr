import { z } from 'zod';
import { LOG_LEVELS, MAX_LOG_FIELDS, MAX_LOG_TEXT, MAX_STACK_LINES } from './protocol.js';

/**
 * What the server accepts from the process of a plugin. **Everything in it is untrusted.** Results and the arguments of
 * requests are only bounded here. The executor, the scraper and the cache check them like those of any provider.
 */

const id = z.int().min(1);
const errorName = z.string().max(100).nullable();
const wireValue = z.strictObject({
  value: z.unknown().optional(),
  bytesAt: z.enum(['body', 'bytes']).optional(),
});
const wireError = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('typed'),
    code: z.string().max(100),
    retryAfterMs: z.number().optional(),
  }),
  z.strictObject({ kind: z.literal('other'), name: errorName }),
]);
const failed = {
  name: errorName,
  stack: z.array(z.string().max(300)).max(MAX_STACK_LINES),
};

export const fromPluginSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('ready'),
    complete: z.boolean(),
    manifest: z.unknown().optional(),
  }),
  z.strictObject({ type: z.literal('failed'), ...failed }),
  z.strictObject({ type: z.literal('crash'), ...failed }),
  z.strictObject({ type: z.literal('result'), call: id, result: wireValue }),
  z.strictObject({ type: z.literal('invalid'), call: id, at: z.string().max(200) }),
  z.strictObject({ type: z.literal('error'), call: id, error: wireError }),
  z.strictObject({
    type: z.literal('request'),
    call: id,
    request: id,
    operation: z.string().max(50),
    args: z.array(z.unknown()).max(5),
  }),
  z.strictObject({
    type: z.literal('log'),
    call: id,
    level: z.enum(LOG_LEVELS),
    message: z.string().max(MAX_LOG_TEXT),
    fields: z
      .record(
        z.string().max(100),
        z.union([z.string().max(MAX_LOG_TEXT), z.number(), z.boolean(), z.null()]),
      )
      .refine((fields) => Object.keys(fields).length <= MAX_LOG_FIELDS),
  }),
  z.strictObject({ type: z.literal('pong'), nonce: id }),
]);

export type PluginMessage = z.output<typeof fromPluginSchema>;
