import { z } from 'zod';
import { readBoundedJson, type JsonLimits, type JsonObject, type JsonValue } from './json.js';
import { categorySchema } from './metadata.js';
import { cachePolicySchema, paginationSchema, ratePolicySchema } from './policy.js';
import { displayText } from './text.js';
import { isExactVersion, isSdkRange } from './version.js';

export const MANIFEST_VERSION = 1;
export const TRANSPORTS = ['http', 'browser', 'browser-session'] as const;
export type Transport = (typeof TRANSPORTS)[number];
/** Methods a scraper request may use. POST is for reads, such as a search form. */
export const HTTP_METHODS = ['GET', 'POST'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];
export const SEARCH_FIELDS = ['aliases', 'year', 'season', 'episode', 'language'] as const;
export type SearchField = (typeof SEARCH_FIELDS)[number];

export const providerIdSchema = z
  .string()
  .max(40)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);

/** A redirect scope names complete path segments and cannot cover the entire origin. */
export const redirectPathPrefixSchema = z
  .string()
  .max(2048)
  .regex(/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u);

const browserScriptSchema = z
  .strictObject({
    pageHost: z.string().refine(isExactHostname),
    host: z.string().refine(isExactHostname),
    path: z
      .string()
      .max(240)
      .regex(/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.js$/u),
  })
  .readonly();

export type BrowserScript = z.output<typeof browserScriptSchema>;

const adHostSchema = z
  .strictObject({
    pageHost: z.string().refine(isExactHostname),
    suffix: z.string().refine(isExactHostname),
  })
  .readonly();

export type AdHost = z.output<typeof adHostSchema>;

const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/** Exact public-style DNS names only: no wildcards, ports, IP literals or local names. */
export function isExactHostname(host: string): boolean {
  if (host.length > 253 || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  const labels = host.split('.');
  return (
    labels.length >= 2 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    /^[a-z]/.test(labels.at(-1) ?? '')
  );
}

const CONFIG_SCHEMA_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 12,
  maxKeys: 500,
  maxArrayLength: 200,
  maxStringLength: 2000,
  maxBytes: 32_768,
});
const REFERENCE_KEYS = new Set(['$ref', '$dynamicRef', '$recursiveRef']);

function hasRemoteReference(value: JsonValue): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([key, item]: [string, JsonValue]) =>
    REFERENCE_KEYS.has(key)
      ? typeof item !== 'string' || !item.startsWith('#')
      : hasRemoteReference(item),
  );
}

const configSchemaSchema = z.unknown().transform((input, context): JsonObject => {
  const result = readBoundedJson(input, CONFIG_SCHEMA_LIMITS);
  let issue = result.ok ? undefined : result.issue;
  if (result.ok) {
    const { value } = result;
    if (typeof value !== 'object' || value === null || (value as JsonObject)['type'] !== 'object') {
      issue = 'must be a JSON Schema with "type": "object"';
    } else if (hasRemoteReference(value)) {
      issue = 'only local "$ref" values are allowed';
    } else {
      return value as JsonObject;
    }
  }
  context.addIssue({ code: 'custom', message: issue ?? 'invalid schema' });
  return z.NEVER;
});

function uniqueList<T extends z.ZodType>(item: T, min: number, max: number) {
  return z
    .array(item)
    .min(min)
    .max(max)
    .refine((values) => new Set(values).size === values.length, 'must not contain duplicates')
    .readonly();
}

export const providerManifestSchema = z
  .strictObject({
    manifestVersion: z.literal(MANIFEST_VERSION),
    id: providerIdSchema,
    version: z.string().refine(isExactVersion, 'must be an exact SemVer version'),
    /** SDK versions this provider supports, as a bounded SemVer range. */
    sdk: z.string().refine(isSdkRange, 'must be a SemVer range with an upper bound'),
    categories: uniqueList(categorySchema, 1, 3),
    capabilities: z
      .strictObject({
        transports: uniqueList(z.enum(TRANSPORTS), 1, TRANSPORTS.length),
        httpMethods: uniqueList(z.enum(HTTP_METHODS), 1, HTTP_METHODS.length).default(['GET']),
        pagination: paginationSchema,
        searchFields: uniqueList(z.enum(SEARCH_FIELDS), 0, SEARCH_FIELDS.length),
      })
      .readonly(),
    allowedHosts: uniqueList(
      z.string().refine(isExactHostname, 'must be an exact hostname'),
      1,
      32,
    ),
    /** Exact script assets allowed only under the named top-level session page. */
    browserScripts: z.array(browserScriptSchema).min(1).max(8).readonly().optional(),
    /** Ad-host suffixes a declared session page may load as subresources, never as navigation. */
    adHosts: z.array(adHostSchema).min(1).max(12).readonly().optional(),
    /** Exact hosts and optional path prefixes approved for one click-scoped HTTP redirect. */
    redirectHops: z
      .array(
        z
          .strictObject({
            source: z.string().refine(isExactHostname),
            via: z.string().refine(isExactHostname),
            destination: z.string().refine(isExactHostname),
            pathPrefix: redirectPathPrefixSchema.optional(),
          })
          .readonly(),
      )
      .min(1)
      .max(8)
      .readonly()
      .optional(),
    ratePolicy: ratePolicySchema,
    cachePolicy: cachePolicySchema,
    configSchema: configSchemaSchema,
    maintainers: z
      .array(
        z.strictObject({ name: displayText(100), contact: displayText(200).optional() }).readonly(),
      )
      .min(1)
      .max(10)
      .readonly(),
    deprecation: z
      .strictObject({
        since: z.iso.date(),
        message: displayText(500),
        removalDate: z.iso.date().optional(),
        replacementId: providerIdSchema.optional(),
      })
      .readonly()
      .optional(),
  })
  .superRefine(({ allowedHosts, browserScripts, adHosts, redirectHops, capabilities }, context) => {
    if (
      adHosts !== undefined &&
      (!capabilities.transports.includes('browser-session') ||
        new Set(adHosts.map(({ pageHost, suffix }) => `${pageHost}:${suffix}`)).size !==
          adHosts.length ||
        adHosts.some(
          ({ pageHost, suffix }) =>
            !allowedHosts.includes(pageHost) ||
            allowedHosts.includes(suffix) ||
            allowedHosts.some((host) => host === suffix || host.endsWith(`.${suffix}`)),
        ))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['adHosts'],
        message: 'ad hosts need a declared session page and must be separate from declared hosts',
      });
    }
    if (
      browserScripts !== undefined &&
      (!capabilities.transports.includes('browser-session') ||
        new Set(browserScripts.map(({ pageHost, host, path }) => `${pageHost}:${host}${path}`))
          .size !== browserScripts.length ||
        browserScripts.some(
          ({ pageHost, host }) => !allowedHosts.includes(pageHost) || allowedHosts.includes(host),
        ))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['browserScripts'],
        message: 'browser scripts need a declared session page and a separate resource host',
      });
    }
    if (redirectHops === undefined) return;
    const triples = new Set(
      redirectHops.map(({ source, via, destination, pathPrefix }) =>
        JSON.stringify([source, via, destination, pathPrefix]),
      ),
    );
    if (
      !capabilities.transports.includes('browser-session') ||
      triples.size !== redirectHops.length ||
      redirectHops.some(
        ({ source, via, destination, pathPrefix }) =>
          !allowedHosts.includes(source) ||
          (allowedHosts.includes(via) && (via !== source || pathPrefix === undefined)) ||
          !allowedHosts.includes(destination),
      )
    ) {
      context.addIssue({
        code: 'custom',
        path: ['redirectHops'],
        message:
          'redirect hops must be distinct and connect declared session hosts through a separate jump host or a path on the source host',
      });
    }
  })
  .readonly();

export type ProviderManifest = z.output<typeof providerManifestSchema>;
export type ProviderManifestInput = z.input<typeof providerManifestSchema>;
