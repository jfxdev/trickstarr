import { z } from 'zod';
import { ProviderError } from './errors.js';
import {
  isPrototypeKey,
  readBoundedJson,
  type JsonLimits,
  type JsonObject,
  type JsonValue,
} from './json.js';
import { HTTP_METHODS, isExactHostname, redirectPathPrefixSchema } from './manifest.js';

function isScraperPath(path: string): boolean {
  // A leading "//" or a backslash would let a path change the host when turned into a URL.
  return path.startsWith('/') && !path.startsWith('//') && /^[^\\?#\s]*$/.test(path);
}

/**
 * The request headers a provider may set. Everything else, including credentials, cookies and
 * `User-Agent`, belongs to the runtime.
 */
export const SCRAPER_HEADERS = ['accept', 'accept-language', 'x-requested-with'] as const;
export type ScraperHeader = (typeof SCRAPER_HEADERS)[number];

/** Limit on a request body as sent. */
export const MAX_SCRAPER_BODY_BYTES = 64 * 1024;

const BODY_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 10,
  maxKeys: 1000,
  maxArrayLength: 1000,
  maxStringLength: 16_384,
  maxBytes: MAX_SCRAPER_BODY_BYTES,
});

// Printable ASCII only, so that a value cannot end its header line.
const headerValue = z
  .string()
  .max(512)
  .regex(/^[\x20-\x7E]+$/, 'must be printable ASCII');

export const scraperHeadersSchema = z.strictObject({
  accept: headerValue.optional(),
  'accept-language': headerValue.optional(),
  'x-requested-with': headerValue.optional(),
} satisfies Record<ScraperHeader, unknown>);
export type ScraperHeaders = z.output<typeof scraperHeadersSchema>;

const jsonBody = z.unknown().transform((input, context): JsonValue => {
  const result = readBoundedJson(input, BODY_LIMITS);
  if (result.ok) return result.value;
  context.addIssue({ code: 'custom', message: result.issue });
  return z.NEVER;
});

const formFields = z
  .record(z.string().min(1).max(200), z.string().max(16_384))
  .refine(
    (fields) => new URLSearchParams(fields).toString().length <= MAX_SCRAPER_BODY_BYTES,
    'value is too large',
  );

export const scraperBodySchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('json'), value: jsonBody }),
  /** Sent as `application/x-www-form-urlencoded`. */
  z.strictObject({ type: z.literal('form'), fields: formFields }),
]);
export type ScraperBody = z.output<typeof scraperBodySchema>;

const target = {
  host: z.string().refine(isExactHostname, 'must be an exact hostname'),
  path: z.string().max(2048).refine(isScraperPath, 'must be an absolute path without a query'),
  query: z.record(z.string(), z.string().max(2048)).optional(),
};

/** A request is a declared host plus a path. Arbitrary URLs cannot be expressed. */
export const scraperRequestSchema = z
  .strictObject({
    ...target,
    /** `GET` when omitted. The manifest must declare `POST`. */
    method: z.enum(HTTP_METHODS).optional(),
    headers: scraperHeadersSchema.optional(),
    body: scraperBodySchema.optional(),
  })
  .refine((request) => request.body === undefined || request.method === 'POST', {
    path: ['body'],
    error: 'a body requires the POST method',
  });
export type ScraperRequest = z.output<typeof scraperRequestSchema>;

/** Limit on the number of ordered steps in one interactive browser session. */
export const MAX_BROWSER_SESSION_STEPS = 8;
/** Limit on a single step's minimum elapsed wait before clicking. */
export const MAX_BROWSER_STEP_DELAY_MS = 30_000;
/** Highest zero-based DOM index accepted when selecting a non-unique control. */
export const MAX_BROWSER_STEP_INDEX = 24;
/** Limit on the keys and positions in one path into a JSON document. */
export const MAX_BROWSER_JSON_PATH_DEPTH = 8;
/** Limit on the body of a final document that is returned as JSON or text. */
export const MAX_BROWSER_RESULT_BYTES = 1024 * 1024;

/** What a session reads of a JSON document, whether to go on with it or to return it. */
export const BROWSER_JSON_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 12,
  maxKeys: 2000,
  maxArrayLength: 1000,
  maxStringLength: MAX_BROWSER_RESULT_BYTES,
  maxBytes: MAX_BROWSER_RESULT_BYTES,
});

const cssSelector = z
  .string()
  .max(500)
  .regex(/^\P{Cc}+$/u, 'must not contain control characters')
  .refine((selector) => selector.trim().length > 0, 'must not be blank')
  .refine((selector) => !selector.includes('>>'), 'must be a single CSS selector');

/** A page load is always a plain GET: no method, headers or body. */
export const renderRequestSchema = z.strictObject({
  ...target,
  /** A CSS selector. */
  waitForSelector: cssSelector.optional(),
});
export type RenderRequest = z.output<typeof renderRequestSchema>;

const browserRouteSchema = z.strictObject({
  host: target.host,
  pathPrefix: target.path.optional(),
});

const PROTOTYPE_KEY_ISSUE = 'must not be a prototype key';

/** One literal key of the root object. A dot in it is part of the key. */
const jsonField = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/, 'must be a JSON object key')
  .refine((key) => !isPrototypeKey(key), PROTOTYPE_KEY_ISSUE);

/** Own keys of objects and positions in arrays, from the root to one string. */
const jsonPath = z.strictObject({
  path: z
    .array(
      z.union([
        z
          .string()
          .max(100)
          .regex(/^\P{Cc}+$/u, 'must be a JSON object key')
          .refine((key) => !isPrototypeKey(key), PROTOTYPE_KEY_ISSUE),
        z
          .int()
          .min(0)
          .max(BROWSER_JSON_LIMITS.maxArrayLength - 1),
      ]),
    )
    .min(1)
    .max(MAX_BROWSER_JSON_PATH_DEPTH)
    .readonly(),
});

const fromJson = z.strictObject({ fromJson: z.union([jsonField, jsonPath]) });
export type BrowserJsonSource = z.output<typeof fromJson>['fromJson'];

/** An attribute of the only element of the current document that matches a selector. */
const fromSelector = z.strictObject({
  fromSelector: cssSelector,
  attribute: z
    .string()
    .max(100)
    .regex(/^(?:href|content|data-[a-z0-9_.-]+)$/, 'must be href, content or data-*'),
});

/**
 * A query value taken as written, from the current URL path, from the last JSON document, or from
 * an attribute in the current document.
 */
export const browserValueSchema = z.union([
  z.string().max(2048),
  z.strictObject({ fromUrl: z.literal('pathname') }),
  fromJson,
  fromSelector,
]);
export type BrowserValue = z.output<typeof browserValueSchema>;

/** A direct GET navigation within declared hosts, keeping the session's cookies. */
export const browserNavigateSchema = z.union([
  z.strictObject({
    host: target.host,
    path: target.path,
    query: z.record(z.string(), browserValueSchema).optional(),
  }),
  fromJson,
  fromSelector,
]);
export type BrowserNavigate = z.output<typeof browserNavigateSchema>;

/** One action in a session: click a published control or navigate to a declared target. */
export const browserStepSchema = z
  .strictObject({
    click: cssSelector.optional(),
    navigate: browserNavigateSchema.optional(),
    /** Minimum elapsed wall time before attempting the action. The call deadline still applies. */
    minDelayMs: z.int().min(0).max(MAX_BROWSER_STEP_DELAY_MS).optional(),
    /** Zero-based DOM order. Omit to require a unique match. */
    index: z.int().min(0).max(MAX_BROWSER_STEP_INDEX).optional(),
    /** The control opens a new window. Only one popup is accepted during this action. */
    popup: z.boolean().optional(),
    destination: browserRouteSchema.extend({
      waitForSelector: cssSelector.optional(),
    }),
    /** An optional same-window link on a declared intermediate document. Its href must match destination. */
    via: z
      .strictObject({
        on: browserRouteSchema,
        click: cssSelector,
        /** One approved HTTP redirect resolved outside Chromium, tied to a published anchor. */
        redirect: z
          .strictObject({
            host: target.host,
            anchor: cssSelector,
            pathPrefix: redirectPathPrefixSchema.optional(),
          })
          .optional(),
      })
      .optional(),
  })
  .refine((step) => (step.click === undefined) !== (step.navigate === undefined), {
    error: 'a step needs exactly one of click or navigate',
  })
  .refine(
    (step) =>
      step.navigate === undefined ||
      (step.index === undefined && step.popup === undefined && step.via === undefined),
    { error: 'a navigation step cannot use click-only options' },
  );
export type BrowserStep = z.output<typeof browserStepSchema>;

const browserResultSchema = z.strictObject({
  type: z.enum(['json', 'text']),
  /** Lowers the limit on the body. */
  maxBytes: z.int().min(1).max(MAX_BROWSER_RESULT_BYTES).optional(),
});
export type BrowserResult = z.output<typeof browserResultSchema>;

/** A bounded sequence of actions in a single isolated browser context. */
export const interactiveRequestSchema = renderRequestSchema.extend({
  steps: z.array(browserStepSchema).min(1).max(MAX_BROWSER_SESSION_STEPS).readonly(),
  /** Returns the body of the final document as `content`, instead of its markup as `html`. */
  result: browserResultSchema.optional(),
});
export type InteractiveRequest = z.output<typeof interactiveRequestSchema>;

export interface ScraperResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export type BrowserContent =
  | { readonly type: 'json'; readonly value: JsonValue }
  | { readonly type: 'text'; readonly text: string };

export interface RenderedPage {
  readonly status: number;
  /** The markup. Empty if the request asked for `content`. */
  readonly html: string;
  /** Only for a session with `result`. */
  readonly content?: BrowserContent;
}

const RESULT_TYPES: Readonly<Record<BrowserResult['type'], RegExp>> = {
  json: /^application\/(?:[a-z0-9.+-]+\+)?json$/,
  text: /^text\/plain$/,
};

/** Reads the final document of a session as what it was asked for, or throws `PARSE_FAILED`. */
export function readBrowserContent(
  { type, maxBytes = MAX_BROWSER_RESULT_BYTES }: BrowserResult,
  contentType: string | undefined,
  body: Uint8Array,
): BrowserContent {
  const refuse = (reason: string) =>
    new ProviderError('PARSE_FAILED', `The final document ${reason}`);
  const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!RESULT_TYPES[type].test(mediaType)) throw refuse(`is not ${type}`);
  if (body.byteLength > maxBytes) throw refuse('is too large');
  let text: string;
  let parsed: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    if (type === 'text') return { type, text };
    parsed = JSON.parse(text);
  } catch {
    throw refuse('is malformed');
  }
  const result = readBoundedJson(parsed, BROWSER_JSON_LIMITS);
  if (!result.ok) throw refuse('has JSON outside the limits');
  return { type, value: result.value };
}

/**
 * Network access, bound by the runtime to one provider, its declared hosts, and the call's
 * signal and deadline. Requests use HTTPS on port 443. Rejects with `ProviderError` for rate
 * limits, challenges, denied access, timeouts, cancellation and unreachable sources, so a 401,
 * 403, 429, 451 or 5xx response never reaches the provider. Other statuses, such as 404, do.
 */
export interface ScopedScraper {
  fetch(request: ScraperRequest): Promise<ScraperResponse>;
  render(request: RenderRequest): Promise<RenderedPage>;
  /** Available with the `browser-session` transport. Steps are awaited and never retried. */
  interact?(request: InteractiveRequest): Promise<RenderedPage>;
}

export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export interface Clock {
  /** Epoch milliseconds. */
  now(): number;
}

/** Cache namespaced by the runtime to one provider and version. Never store credentials. */
export interface ScopedCache {
  get(key: string): Promise<JsonValue | undefined>;
  set(key: string, value: JsonValue, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ProviderContext<C extends JsonObject = JsonObject> {
  /** Validated against the manifest's `configSchema`, with defaults applied. */
  readonly config: Readonly<C>;
  readonly scraper: ScopedScraper;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly cache?: ScopedCache;
  readonly signal: AbortSignal;
  /** Epoch milliseconds by which the call must have finished. */
  readonly deadline: number;
}

/** Throws `CANCELLED` or `TIMEOUT` if the call must not continue. */
export function assertActive(
  context: Pick<ProviderContext, 'signal' | 'clock' | 'deadline'>,
): void {
  if (context.signal.aborted) {
    const reason: unknown = context.signal.reason;
    if (reason instanceof Error && reason.name === 'TimeoutError') {
      throw new ProviderError('TIMEOUT', 'The deadline elapsed');
    }
    throw new ProviderError('CANCELLED', 'The call was cancelled');
  }
  if (context.clock.now() >= context.deadline) {
    throw new ProviderError('TIMEOUT', 'The deadline elapsed');
  }
}
