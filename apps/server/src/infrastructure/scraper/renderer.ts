import {
  BROWSER_JSON_LIMITS,
  MAX_BROWSER_RESULT_BYTES,
  ProviderError,
  readBoundedJson,
  readBrowserContent,
  type AdHost,
  type BrowserJsonSource,
  type BrowserNavigate,
  type BrowserResult,
  type BrowserScript,
  type BrowserStep,
  type BrowserValue,
  type Clock,
  type InteractiveRequest,
  type JsonObject,
  type JsonValue,
  type RenderedPage,
  type RenderRequest,
} from '@trickstarr/sdk';
import type { BrowserContext, Page, Request, Response, Route } from 'playwright-core';
import { sleep, SourceFailure } from '../../application/network/failure.js';
import type { Attempt } from '../../application/network/governor.js';
import type { SessionEvent, SessionPhase } from '../../application/network/session-timeline.js';
import { followActivatedAnchor } from './activated-anchor.js';
import type { AdBlocker } from './ad-blocker.js';
import type { BrowserPool } from './browser-pool.js';
import { abortable, type Dialer } from './dialer.js';
import { openEgressProxy, type EgressProxy } from './egress-proxy.js';
import { failureOf } from './outcome.js';
import {
  coversAdHost,
  isAllowedUrl,
  isReadMethod,
  MAX_TARGET_LENGTH,
  targetUrl,
} from './target.js';
import type { TlsIdentity } from './tls-identity.js';
import { PolicyViolation } from './violation.js';

export interface RendererOptions {
  readonly pool: BrowserPool;
  readonly dialer: Dialer;
  readonly identity: TlsIdentity;
  /** Replaces the system certificate authorities. For tests only. */
  readonly ca?: string | undefined;
  readonly blocker: AdBlocker;
  readonly clock: Clock;
  readonly userAgent: string;
  readonly maxResponseBytes: number;
  readonly maxRequests: number;
  readonly maxBytes: number;
}

export interface RenderCall extends Attempt {
  readonly allowedHosts: readonly string[];
  readonly browserScripts?: readonly BrowserScript[];
  readonly adHosts?: readonly AdHost[];
  /** Told what a finished render refused, for diagnostics. */
  readonly onBlocked: (counts: { readonly ads: number; readonly denied: number }) => void;
  readonly onDocument?: (step: number, host: string, status: number) => void;
  /** Told how a session went, whether it succeeded or not. */
  readonly onSession?: (events: readonly SessionEvent[]) => void;
  readonly onScript?: (host: string, path: string, status: number) => void;
  readonly onStepFailure?: (step: number, phase: SessionPhase) => void;
}

export interface Renderer {
  render(request: RenderRequest, call: RenderCall): Promise<RenderedPage>;
  interact(request: InteractiveRequest, call: RenderCall): Promise<RenderedPage>;
}

// None of these changes the markup a provider reads.
const UNNEEDED_TYPES = new Set(['image', 'media', 'font']);

// Peer connections and WebTransport would leave the proxy's reach.
const DISABLE_PEER_APIS = `for (const name of
  ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'WebTransport']) {
  Object.defineProperty(globalThis, name, { value: undefined });
}`;

// How long to wait for the body of a refusal, which may show that it is a challenge.
const REFUSAL_WAIT_MS = 2000;

/** Longest value taken from a document for one query parameter. A whole URL has the limit of any other target. */
const MAX_QUERY_VALUE_LENGTH = 400;

interface Traffic {
  /** Requests the page was seen to ask for. The proxy has its own count, which is complete. */
  requests: number;
  bytes: number;
  ads: number;
  denied: number;
  /** Why the render was cut short, if it was. */
  ending: Error | undefined;
  /** Aborted with `ending`, so that no wait of a session outlives it. */
  readonly stop: AbortController;
  /** The response of the latest document of each page in this context. */
  readonly documents: WeakMap<Page, Response>;
  sawDocument: boolean;
  popupOpener: Page | undefined;
  popup: Page | undefined;
  openingDocument: Response | undefined;
  step: number;
  phase: SessionPhase;
  /** The declared host that a document was last requested from. */
  host: string;
  /** Whether the call got as far as a page. */
  opened: boolean;
  readonly events: SessionEvent[];
  /** When the last event was, or the start. */
  since: number;
}

function tooLarge(): SourceFailure {
  return new SourceFailure('UNAVAILABLE', 'The page is too large', { impact: 'failure' });
}

export function createRenderer(options: RendererOptions): Renderer {
  const { pool, dialer, identity, ca, blocker, clock, userAgent } = options;
  const { maxResponseBytes, maxRequests, maxBytes } = options;

  const escaped = () => new PolicyViolation('The page led to a destination that is not allowed');

  function end(context: BrowserContext | undefined, traffic: Traffic, reason: Error): void {
    traffic.ending ??= reason;
    traffic.stop.abort();
    void context?.close().catch(() => undefined);
  }

  function note(traffic: Traffic, host: string, status: number | null): void {
    const { step, phase, since } = traffic;
    traffic.since = clock.now();
    traffic.events.push({ step, phase, host, status, durationMs: traffic.since - since });
  }

  function judge(response: Response, text: string): SourceFailure | undefined {
    const answer = { status: response.status(), headers: response.headers(), text: () => text };
    return failureOf(answer, clock.now());
  }

  /** Why the source refused a document, if its status and headers already say that it did. */
  async function refusal(response: Response): Promise<SourceFailure | undefined> {
    const known = judge(response, '');
    if (known === undefined) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(resolve, REFUSAL_WAIT_MS, '');
    });
    const body = await Promise.race([response.text().catch(() => ''), late]);
    clearTimeout(timer);
    return judge(response, body) ?? known;
  }

  function owner(request: Request): Page | undefined {
    try {
      return request.frame().page();
    } catch {
      return undefined;
    }
  }

  function topDocument(request: Request): boolean {
    if (!request.isNavigationRequest()) return false;
    try {
      return request.frame().parentFrame() === null;
    } catch {
      // Chromium can report a popup's first navigation before attaching its frame.
      return request.resourceType() === 'document';
    }
  }

  function parseUrl(raw: string): URL | undefined {
    return URL.canParse(raw) ? new URL(raw) : undefined;
  }

  async function filter(
    route: Route,
    traffic: Traffic,
    call: RenderCall,
    interactive: boolean,
    proxy: EgressProxy,
  ): Promise<void> {
    const request = route.request();
    const url = parseUrl(request.url());
    const type = request.resourceType();
    const topNavigation = topDocument(request);

    if (interactive && url !== undefined && call.browserScripts !== undefined && !topNavigation) {
      if (
        type === 'script' &&
        request.method() === 'GET' &&
        request.redirectedFrom() === null &&
        !request.isNavigationRequest() &&
        url.search === '' &&
        url.hash === ''
      ) {
        let document: URL | undefined;
        let topFrame = false;
        try {
          const frame = request.frame();
          document = parseUrl(frame.url());
          topFrame = frame.parentFrame() === null;
        } catch {
          document = undefined;
        }
        if (
          topFrame &&
          document !== undefined &&
          call.browserScripts.some(
            ({ pageHost, host, path }) =>
              isAllowedUrl(document, [pageHost]) &&
              isAllowedUrl(url, [host]) &&
              url.pathname === path,
          )
        ) {
          if (proxy.approveScript(url)) {
            await route.continue();
          } else {
            traffic.denied += 1;
            await route.abort('blockedbyclient');
          }
          return;
        }
      }
    }
    if (interactive && url !== undefined && call.adHosts !== undefined && !topNavigation) {
      let mainHost: string | undefined;
      try {
        const page = owner(request);
        mainHost = page === undefined ? undefined : parseUrl(page.mainFrame().url())?.hostname;
      } catch {
        mainHost = undefined;
      }
      if (
        type !== 'document' &&
        !request.isNavigationRequest() &&
        isReadMethod(request.method()) &&
        url.hash === '' &&
        mainHost !== undefined &&
        !call.allowedHosts.includes(url.hostname) &&
        call.adHosts.some((ad) => ad.pageHost === mainHost && coversAdHost(ad, url.hostname))
      ) {
        if (proxy.approveAd(url)) {
          await route.continue();
        } else {
          traffic.denied += 1;
          await route.abort('blockedbyclient');
        }
        return;
      }
    }

    if (
      interactive &&
      topNavigation &&
      traffic.popupOpener === undefined &&
      owner(request) === undefined
    ) {
      await route.abort('blockedbyclient');
      return;
    }

    // The proxy of a session has the count, and keeps enough of it for the documents.
    const full = () =>
      interactive ? !topNavigation && !proxy.hasRoom : (traffic.requests += 1) > maxRequests;
    if (
      url === undefined ||
      !isAllowedUrl(url, call.allowedHosts) ||
      !isReadMethod(request.method())
    ) {
      traffic.denied += 1;
    } else if (UNNEEDED_TYPES.has(type) || full()) {
      // Not counted as ads or refusals.
    } else if (
      !topNavigation &&
      blocker.blocks({ url: url.href, sourceUrl: request.frame().url(), type })
    ) {
      traffic.ads += 1;
    } else {
      await route.continue();
      return;
    }
    await route.abort('blockedbyclient');
  }

  async function prepare(
    context: BrowserContext,
    traffic: Traffic,
    call: RenderCall,
    interactive: boolean,
    proxy: EgressProxy,
  ): Promise<Page> {
    await context.route('**/*', (route) =>
      // A request that cannot be judged is refused. The context may also be closing.
      filter(route, traffic, call, interactive, proxy).catch(() =>
        route.abort().catch(() => undefined),
      ),
    );
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    await context.addInitScript({ content: DISABLE_PEER_APIS });

    const initial = await context.newPage();
    // Context-level events also catch the opening request of a popup and every redirect.
    context.on('request', (request) => {
      if (request.redirectedFrom() !== null) traffic.requests += 1;
      if (!topDocument(request) || (!interactive && owner(request) !== initial)) return;
      const url = parseUrl(request.url());
      if (
        url !== undefined &&
        isAllowedUrl(url, call.allowedHosts) &&
        // Interception has refused the request. A render goes on without it, a session cannot.
        (!interactive || isReadMethod(request.method()))
      ) {
        traffic.host = url.hostname;
        return;
      }
      // What is left of the page is not what was asked for, so the render ends here.
      end(context, traffic, escaped());
    });
    context.on('response', (response) => {
      const status = response.status();
      if (!topDocument(response.request())) {
        if (interactive && response.request().resourceType() === 'script') {
          const scriptUrl = parseUrl(response.url());
          const match = call.browserScripts?.find(
            ({ host, path }) => scriptUrl?.hostname === host && scriptUrl.pathname === path,
          );
          if (match !== undefined) call.onScript?.(match.host, match.path, status);
        }
        return;
      }
      const url = parseUrl(response.url());
      if (interactive && url !== undefined && call.allowedHosts.includes(url.hostname)) {
        note(traffic, url.hostname, status);
        call.onDocument?.(traffic.step, url.hostname, status);
      }
      if (status >= 300 && status < 400) {
        // A redirect carrying challenge headers stops the session before the next hop.
        const redirectRefusal = interactive ? judge(response, '') : undefined;
        if (redirectRefusal !== undefined) end(context, traffic, redirectRefusal);
        return;
      }
      const page = owner(response.request());
      if (!interactive && page !== initial) return;
      // A popup's first response can predate its Page and is bound once the click resolves.
      if (page === undefined && traffic.popupOpener === undefined) return;
      const later = page !== undefined && traffic.documents.has(page);
      if (page === undefined) {
        if (traffic.openingDocument !== undefined) end(context, traffic, escaped());
        traffic.openingDocument = response;
      } else {
        traffic.documents.set(page, response);
      }
      traffic.sawDocument = true;
      if (!later && !interactive) return;
      // A refusal after a redirect or click ends the session before the next action.
      void refusal(response).then((refused) => {
        if (refused !== undefined) end(context, traffic, refused);
      });
    });

    async function monitor(page: Page): Promise<void> {
      if (interactive) {
        page.on('download', (download) => {
          void download.cancel().catch(() => undefined);
          end(context, traffic, escaped());
        });
        page.on('framenavigated', (frame) => {
          if (frame !== page.mainFrame() || frame.url() === 'about:blank') return;
          const url = parseUrl(frame.url());
          if (url === undefined || !isAllowedUrl(url, call.allowedHosts)) {
            end(context, traffic, escaped());
          }
        });
      }
      // Counts decoded bytes: non-session renders pass on what the source sent, still compressed.
      const session = await context.newCDPSession(page);
      await session.send('Network.enable');
      session.on('Network.dataReceived', ({ dataLength }) => {
        traffic.bytes += dataLength;
        if (traffic.bytes > maxBytes) end(context, traffic, tooLarge());
      });
    }

    context.on('page', (popup) => {
      const opener = traffic.popupOpener;
      if (!interactive || opener === undefined || traffic.popup !== undefined) {
        void popup.close().catch(() => undefined);
        return;
      }
      traffic.popup = popup;
      void popup
        .opener()
        .then(async (actual) => {
          if (actual === opener) await monitor(popup);
          else end(context, traffic, escaped());
        })
        .catch((cause: unknown) => {
          // Never go on with a window that nobody watches.
          end(
            context,
            traffic,
            new SourceFailure('UNAVAILABLE', 'The new window could not be watched', {
              impact: 'failure',
              cause,
            }),
          );
        });
    });
    await monitor(initial);
    return initial;
  }

  /** Explains why a page could not be loaded or read. */
  function explain(error: unknown, traffic: Traffic, proxy: EgressProxy): Error {
    if (traffic.ending !== undefined) return traffic.ending;
    if (error instanceof Error && error.name === 'ProviderError') return error;
    // The first navigation can only be refused for the address its host resolves to.
    if (proxy.denied > 0 && !traffic.sawDocument) {
      return new PolicyViolation('The page led to an address that is not allowed');
    }
    return new SourceFailure('UNAVAILABLE', 'The page could not be loaded', {
      impact: 'failure',
      transient: true,
      cause: error,
    });
  }

  /** Markup, and the document it belongs to. */
  interface Rendered {
    readonly source: Response;
    readonly html: string;
  }

  /** The markup now in the page, unless the source refused the document it belongs to. */
  async function read(page: Page, traffic: Traffic, first: Response): Promise<Rendered> {
    let source: Response;
    let html: string;
    do {
      source = traffic.documents.get(page) ?? first;
      html = await page.content();
    } while (source !== (traffic.documents.get(page) ?? first));
    const refused = judge(source, html);
    if (refused !== undefined) throw refused;
    return { source, html };
  }

  async function load(
    page: Page,
    url: URL,
    request: RenderRequest,
    traffic: Traffic,
    timeout: () => number,
  ) {
    // Only for the headers: a refusal may never finish loading.
    const response = await page.goto(url.href, { waitUntil: 'commit', timeout: timeout() });
    if (response === null) throw new Error('No response');
    const refused = await refusal(response);
    if (refused !== undefined) throw refused;
    await page.waitForLoadState('load', { timeout: timeout() });
    if (request.waitForSelector !== undefined) {
      // Before waiting for content: a challenge page would never contain it.
      await read(page, traffic, response);
      await page.waitForSelector(`css=${request.waitForSelector}`, {
        state: 'attached',
        timeout: timeout(),
      });
    }
    const rendered = await read(page, traffic, response);
    if (Buffer.byteLength(rendered.html) > maxResponseBytes) throw tooLarge();
    // Where the redirects of the source led, not where a script went on to afterwards.
    return { rendered, landed: new URL(response.url()) };
  }

  /** Whether the latest document of a page is the one in it, and not `before` or one on its way. */
  function committed(page: Page, traffic: Traffic, before: Response | undefined): boolean {
    const document = traffic.documents.get(page);
    const url = parseUrl(page.url());
    if (document === undefined || document === before || url === undefined) return false;
    url.hash = '';
    return url.href === document.url();
  }

  async function click(
    page: Page,
    step: BrowserStep,
    traffic: Traffic,
    expected: (url: URL) => boolean,
    allowedHosts: readonly string[],
    timeout: () => number,
    linkMustLeadTo?: (url: URL) => boolean,
    redirect?: {
      readonly host: string;
      readonly anchor: string;
      readonly pathPrefix?: string | undefined;
      readonly proxy: EgressProxy;
    },
  ): Promise<Page> {
    if (step.click === undefined) throw escaped();
    const matched = page.locator(`css=${step.click}`);
    if (step.index === undefined) {
      await matched.first().waitFor({ state: 'attached', timeout: timeout() });
      if ((await matched.count()) > 1) {
        throw new ProviderError('PARSE_FAILED', 'The control of a step is not unique');
      }
    }
    const selected = step.index === undefined ? matched : matched.nth(step.index);
    // Bind the action to this document so a navigation detaches it rather than reselecting.
    const control = await selected.elementHandle({ timeout: timeout() });
    try {
      const current = parseUrl(page.url());
      if (current === undefined || !expected(current)) throw escaped();
      const target = await control.evaluate((element) => {
        const anchor = element.closest('a[href], area[href]');
        if (anchor !== null) {
          return {
            kind: 'link' as const,
            href: anchor.getAttribute('href') ?? '',
            base: anchor.baseURI,
            download: anchor.hasAttribute('download'),
          };
        }
        const tag = element.tagName.toLowerCase();
        const type = (element.getAttribute('type') ?? '').toLowerCase();
        const isSubmit =
          (tag === 'button' && (type === '' || type === 'submit')) ||
          (tag === 'input' && (type === 'submit' || type === 'image'));
        if (isSubmit) {
          const form = element.closest('form');
          if (form !== null) {
            return {
              kind: 'form' as const,
              method: (
                element.getAttribute('formmethod') ??
                form.getAttribute('method') ??
                'get'
              ).toUpperCase(),
              action:
                element.getAttribute('formaction') ?? form.getAttribute('action') ?? form.baseURI,
              base: form.baseURI,
            };
          }
        }
        return null;
      });
      if (target?.kind === 'link') {
        const resolved = URL.canParse(target.href, target.base)
          ? new URL(target.href, target.base)
          : undefined;
        if (target.download || resolved === undefined) throw escaped();
        if (
          redirect !== undefined &&
          linkMustLeadTo !== undefined &&
          destination(redirect)(resolved) &&
          resolved.hash === '' &&
          resolved.href.length <= MAX_TARGET_LENGTH
        ) {
          await followActivatedAnchor(
            page,
            control,
            redirect.anchor,
            resolved,
            current,
            timeout,
            async () => {
              const next = await redirect.proxy.redirectOnce(
                resolved,
                redirect.host,
                clock,
                userAgent,
              );
              if (!linkMustLeadTo(next) || !isAllowedUrl(next, allowedHosts)) throw escaped();
              return next;
            },
          );
          return page;
        }
        if (!isAllowedUrl(resolved, allowedHosts) || linkMustLeadTo?.(resolved) === false) {
          throw escaped();
        }
      } else if (target?.kind === 'form') {
        if (linkMustLeadTo !== undefined) throw escaped();
        const resolved = URL.canParse(target.action, target.base)
          ? new URL(target.action, target.base)
          : undefined;
        if (
          !isReadMethod(target.method) ||
          resolved === undefined ||
          !isAllowedUrl(resolved, allowedHosts)
        ) {
          throw escaped();
        }
      } else if (linkMustLeadTo !== undefined) {
        throw escaped();
      }

      if (step.popup !== true) {
        // The destination may match the present page as well, so its URL alone says nothing.
        const before = traffic.documents.get(page);
        const next = page.waitForEvent('framenavigated', {
          predicate: (frame) => frame === page.mainFrame() && committed(page, traffic, before),
          timeout: timeout(),
        });
        next.catch(() => undefined);
        await control.click({ timeout: timeout() });
        await next;
        return page;
      }

      // Arm popup tracking only once the control is actionable.
      await control.click({ trial: true, timeout: timeout() });
      traffic.popupOpener = page;
      try {
        const [next] = await Promise.all([
          page.waitForEvent('popup', { timeout: timeout() }),
          control.click({ timeout: timeout() }),
        ]);
        if (next !== traffic.popup) throw escaped();
        const opening = traffic.openingDocument;
        if (opening !== undefined && !traffic.documents.has(next)) {
          const loaded = parseUrl(next.url());
          if (loaded === undefined) throw escaped();
          loaded.hash = '';
          if (loaded.href !== opening.url()) throw escaped();
          traffic.documents.set(next, opening);
        }
        return next;
      } finally {
        traffic.popupOpener = undefined;
        traffic.popup = undefined;
        traffic.openingDocument = undefined;
      }
    } finally {
      await control.dispose().catch(() => undefined);
    }
  }

  function destination(expected: BrowserStep['destination']): (url: URL) => boolean {
    const { host } = expected;
    // As the browser writes it: encoded, and without dot segments.
    const pathPrefix =
      expected.pathPrefix === undefined
        ? undefined
        : targetUrl(host, expected.pathPrefix, undefined).pathname;
    const descendants =
      pathPrefix !== undefined && !pathPrefix.endsWith('/') ? `${pathPrefix}/` : pathPrefix;
    return (url) =>
      isAllowedUrl(url, [host]) &&
      (descendants === undefined ||
        url.pathname === pathPrefix ||
        url.pathname.startsWith(descendants));
  }

  /** Reads a bounded JSON document returned by a session navigation. */
  async function jsonDocument(response: Response): Promise<JsonObject | undefined> {
    if (!response.headers()['content-type']?.includes('application/json')) return undefined;
    const text = await response.text();
    if (Buffer.byteLength(text) > BROWSER_JSON_LIMITS.maxBytes) return undefined;
    try {
      const result = readBoundedJson(JSON.parse(text), BROWSER_JSON_LIMITS);
      if (
        !result.ok ||
        result.value === null ||
        typeof result.value !== 'object' ||
        Array.isArray(result.value)
      ) {
        return undefined;
      }
      return result.value as JsonObject;
    } catch {
      return undefined;
    }
  }

  /** What the documents of a session offer to the next navigation. */
  interface Published {
    readonly page: Page;
    /** Whether the page still has the document where the last step ended. Its URL alone does not say so. */
    readonly unchanged: () => boolean;
    readonly lastJson: JsonObject | undefined;
    readonly timeout: () => number;
  }

  const unusable = () =>
    new ProviderError('PARSE_FAILED', 'The session did not publish a usable value');

  function usable(value: unknown, maxLength: number): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
      throw unusable();
    }
    return value;
  }

  /** Follows own keys and positions only. A string is one literal key, also with dots in it. */
  function jsonValue(document: JsonObject | undefined, source: BrowserJsonSource): unknown {
    let value: JsonValue | undefined = document;
    for (const part of typeof source === 'string' ? [source] : source.path) {
      if (typeof value !== 'object' || value === null) return undefined;
      if (Array.isArray(value) !== (typeof part === 'number')) return undefined;
      if (!Object.hasOwn(value, part)) return undefined;
      value = (value as Readonly<Record<string | number, JsonValue>>)[part];
    }
    return value;
  }

  /** An attribute as written, and what a relative URL in it refers to. */
  async function attributeOf(
    { page, unchanged, timeout }: Published,
    selector: string,
    attribute: string,
  ) {
    const matched = page.locator(`css=${selector}`);
    await matched.first().waitFor({ state: 'attached', timeout: timeout() });
    if ((await matched.count()) > 1) {
      throw new ProviderError('PARSE_FAILED', 'The source of a value is not unique');
    }
    const element = await matched.elementHandle({ timeout: timeout() });
    try {
      // The wait goes on in the next document if the page moves, but the element belongs to only one.
      if (!unchanged()) throw unusable();
      return await element.evaluate(
        (node, name) => ({ value: node.getAttribute(name), base: node.baseURI }),
        attribute,
      );
    } finally {
      await element.dispose().catch(() => undefined);
    }
  }

  async function resolveValue(value: BrowserValue, from: Published): Promise<string> {
    if (typeof value === 'string') return value;
    if ('fromUrl' in value) {
      const { pathname } = new URL(from.page.url());
      let path: string;
      try {
        path = decodeURIComponent(pathname);
      } catch {
        path = pathname;
      }
      return path.replace(/^\/+|\/+$/g, '');
    }
    const found =
      'fromJson' in value
        ? jsonValue(from.lastJson, value.fromJson)
        : (await attributeOf(from, value.fromSelector, value.attribute)).value;
    return usable(found, MAX_QUERY_VALUE_LENGTH);
  }

  async function resolveNavigate(
    navigate: BrowserNavigate,
    from: Published,
    allowedHosts: readonly string[],
  ): Promise<URL> {
    let url: URL;
    if ('host' in navigate) {
      const query: Record<string, string> = {};
      for (const [key, value] of Object.entries(navigate.query ?? {})) {
        query[key] = await resolveValue(value, from);
      }
      url = targetUrl(
        navigate.host,
        navigate.path,
        navigate.query === undefined ? undefined : query,
      );
    } else {
      // Only a document has something that a relative URL can refer to.
      const { value, base } =
        'fromJson' in navigate
          ? { value: jsonValue(from.lastJson, navigate.fromJson), base: undefined }
          : await attributeOf(from, navigate.fromSelector, navigate.attribute);
      const published = usable(value, MAX_TARGET_LENGTH);
      if (!URL.canParse(published, base)) throw escaped();
      url = new URL(published, base);
      // Encoding may have made it longer.
      if (url.href.length > MAX_TARGET_LENGTH) throw unusable();
    }
    if (!isAllowedUrl(url, allowedHosts)) throw escaped();
    return url;
  }

  async function navigateStep(
    step: BrowserNavigate,
    from: Published,
    allowedHosts: readonly string[],
  ): Promise<JsonObject | undefined> {
    const { page, timeout } = from;
    const url = await resolveNavigate(step, from, allowedHosts);
    const response = await page.goto(url.href, { waitUntil: 'commit', timeout: timeout() });
    if (response === null) throw new Error('No response');
    const refused = await refusal(response);
    if (refused !== undefined) throw refused;
    await page.waitForLoadState('load', { timeout: timeout() });
    return jsonDocument(response);
  }

  /** The body of the final document, instead of the markup that the browser shows it with. */
  async function contentOf(
    page: Page,
    traffic: Traffic,
    { source }: Rendered,
    { type, maxBytes = maxResponseBytes }: BrowserResult,
  ): Promise<RenderedPage> {
    // Another document may have followed, and its body does not belong to the one that was judged.
    if (traffic.documents.get(page) !== source || !committed(page, traffic, undefined)) {
      throw unusable();
    }
    const limit = Math.min(maxBytes, maxResponseBytes, MAX_BROWSER_RESULT_BYTES);
    const content = readBrowserContent(
      { type, maxBytes: limit },
      source.headers()['content-type'],
      await source.body(),
    );
    return { status: source.status(), html: '', content };
  }

  async function passIntermediate(
    page: Page,
    step: BrowserStep,
    traffic: Traffic,
    call: RenderCall,
    proxy: EgressProxy,
    timeout: () => number,
  ): Promise<void> {
    const { via } = step;
    if (via === undefined) return;
    const atFinal = destination(step.destination);
    const atIntermediate = destination(via.on);
    await page.waitForURL((url) => atFinal(url) || atIntermediate(url), {
      waitUntil: 'load',
      timeout: timeout(),
    });
    const landed = parseUrl(page.url());
    if (landed !== undefined && atFinal(landed)) return;
    if (landed === undefined || !atIntermediate(landed)) throw escaped();

    const response = traffic.documents.get(page);
    if (response === undefined) {
      throw new ProviderError('PARSE_FAILED', 'No intermediate document followed the click');
    }
    const rendered = await read(page, traffic, response);
    if (Buffer.byteLength(rendered.html) > maxResponseBytes) throw tooLarge();

    // An automatic navigation may still occur from a document that offers a manual fallback.
    const shouldClick = await Promise.race([
      page.waitForURL(atFinal, { waitUntil: 'load', timeout: timeout() }).then(
        () => false,
        () => false,
      ),
      page.waitForSelector(`css=${via.click}`, { state: 'visible', timeout: timeout() }).then(
        () => true,
        () => false,
      ),
    ]);
    const afterWait = parseUrl(page.url());
    if (afterWait !== undefined && atFinal(afterWait)) return;
    if (!shouldClick)
      throw new ProviderError('TIMEOUT', 'The intermediate control was not published');

    await proxy.judged();
    const afterJudged = parseUrl(page.url());
    if (afterJudged !== undefined && atFinal(afterJudged)) return;
    traffic.phase = 'click';
    try {
      await click(
        page,
        { click: via.click, destination: step.destination },
        traffic,
        atIntermediate,
        call.allowedHosts,
        timeout,
        atFinal,
        via.redirect === undefined ? undefined : { ...via.redirect, proxy },
      );
    } catch (error) {
      // The page may still reach the destination on its own while the fallback is clicked.
      const now = parseUrl(page.url());
      if (now !== undefined && atFinal(now)) return;
      throw error;
    }
  }

  async function finishStep(
    page: Page,
    step: BrowserStep,
    traffic: Traffic,
    timeout: () => number,
    /** Whether the markup is what the provider gets. The body of a result has a limit of its own. */
    returnsMarkup: boolean,
  ): Promise<Rendered> {
    const { waitForSelector } = step.destination;
    const atDestination = destination(step.destination);

    await page.waitForURL(atDestination, { waitUntil: 'load', timeout: timeout() });
    const response = traffic.documents.get(page);
    if (response === undefined) {
      throw new ProviderError('PARSE_FAILED', 'No loaded document followed the click');
    }
    // Check for refusals/challenges before waiting for selectors that will never appear.
    await read(page, traffic, response);
    if (waitForSelector !== undefined) {
      await page.waitForSelector(`css=${waitForSelector}`, {
        state: 'visible',
        timeout: timeout(),
      });
    }
    const rendered = await read(page, traffic, response);
    const current = parseUrl(page.url());
    if (current === undefined || !atDestination(current)) throw escaped();
    if (returnsMarkup && Buffer.byteLength(rendered.html) > maxResponseBytes) throw tooLarge();
    return rendered;
  }

  async function run(
    request: RenderRequest | InteractiveRequest,
    call: RenderCall,
  ): Promise<RenderedPage> {
    const steps = 'steps' in request ? request.steps : undefined;
    const interactive = steps !== undefined;
    const url = targetUrl(request.host, request.path, request.query);
    const timeout = () => Math.max(1, call.deadline - clock.now()) + 1000;
    const traffic: Traffic = {
      requests: 0,
      bytes: 0,
      ads: 0,
      denied: 0,
      ending: undefined,
      stop: new AbortController(),
      documents: new WeakMap(),
      sawDocument: false,
      popupOpener: undefined,
      popup: undefined,
      openingDocument: undefined,
      step: 0,
      phase: 'load',
      host: request.host,
      opened: false,
      events: [],
      since: clock.now(),
    };
    let opened: BrowserContext | undefined;
    const proxy = await openEgressProxy({
      dialer,
      identity,
      ca,
      allowedHosts: call.allowedHosts,
      maxRequests,
      maxBytes,
      signal: call.signal,
      admit: (host, signal, lane) => call.pace(host, signal, lane),
      onExhausted: (reason) => {
        end(opened, traffic, reason);
      },
      ...(call.browserScripts === undefined ? {} : { scripts: call.browserScripts }),
      ...(call.adHosts === undefined ? {} : { adHosts: call.adHosts }),
      ...(interactive
        ? {
            session: {
              cookies: async (target, signal) => {
                if (opened === undefined) return new Set();
                const { hostname } = new URL(target);
                const cookies = await abortable(opened.cookies(target), signal);
                // Keep only host-only cookies (Playwright prefixes Domain= cookies with a dot).
                return new Set(
                  cookies
                    .filter(({ domain }) => domain === hostname)
                    .map(({ name, value }) => `${name}=${value}`),
                );
              },
              refusal: (answer, isDocument) => {
                const failure = failureOf(answer, clock.now());
                // A script or frame that merely fails does not make the document useless.
                return !isDocument && failure?.impact === 'failure' ? undefined : failure;
              },
              onDocumentDenied: (reason) => {
                end(opened, traffic, reason);
              },
            },
          }
        : {}),
    });
    try {
      return await pool.withContext(
        {
          proxy: proxy.access(),
          userAgent,
          serviceWorkers: 'block',
          acceptDownloads: false,
        },
        call.signal,
        async (context) => {
          opened = context;
          try {
            let page = await prepare(context, traffic, call, interactive, proxy);
            traffic.opened = true;
            const first = await load(page, url, request, traffic, timeout);
            const { landed } = first;
            let { rendered } = first;
            let expected = (current: URL) =>
              isAllowedUrl(current, [landed.hostname]) && current.pathname === landed.pathname;
            let lastJson: JsonObject | undefined;
            const result = 'steps' in request ? request.result : undefined;
            for (const step of steps ?? []) {
              traffic.step += 1;
              if (step.minDelayMs !== undefined && step.minDelayMs > 0) {
                if (clock.now() + step.minDelayMs >= call.deadline) {
                  throw new ProviderError('TIMEOUT', 'The deadline elapsed');
                }
                traffic.phase = 'wait';
                await sleep(step.minDelayMs, AbortSignal.any([call.signal, traffic.stop.signal]));
              }
              traffic.phase = 'click';
              await proxy.judged();
              if (traffic.ending !== undefined) throw traffic.ending;
              const previous = page;
              if (step.navigate === undefined) {
                page = await click(page, step, traffic, expected, call.allowedHosts, timeout);
                lastJson = undefined;
              } else {
                const { source } = rendered;
                const unchanged = () => {
                  const current = parseUrl(previous.url());
                  return (
                    traffic.documents.get(previous) === source &&
                    current !== undefined &&
                    expected(current)
                  );
                };
                lastJson = await navigateStep(
                  step.navigate,
                  { page, unchanged, lastJson, timeout },
                  call.allowedHosts,
                );
              }
              traffic.phase = 'destination';
              await passIntermediate(page, step, traffic, call, proxy, timeout);
              traffic.phase = 'destination';
              rendered = await finishStep(
                page,
                step,
                traffic,
                timeout,
                result === undefined || step !== steps?.at(-1),
              );
              expected = destination(step.destination);
              if (page !== previous) await previous.close();
            }
            const answer: RenderedPage =
              result === undefined
                ? { status: rendered.source.status(), html: rendered.html }
                : await contentOf(page, traffic, rendered, result);
            await proxy.judged();
            // Either may have happened after the page had loaded.
            if (traffic.ending !== undefined) throw traffic.ending;
            return answer;
          } catch (error) {
            throw explain(error, traffic, proxy);
          }
        },
      );
    } catch (error) {
      if (interactive) {
        note(traffic, traffic.host, null);
        call.onStepFailure?.(traffic.step, traffic.phase);
      }
      throw error;
    } finally {
      if (interactive && traffic.opened) call.onSession?.(traffic.events);
      call.onBlocked({ ads: traffic.ads, denied: traffic.denied + proxy.denied });
      await proxy.close();
    }
  }

  return { render: run, interact: run };
}
