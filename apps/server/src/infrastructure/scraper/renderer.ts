import {
  ProviderError,
  type AdHost,
  type BrowserScript,
  type BrowserStep,
  type Clock,
  type InteractiveRequest,
  type RenderedPage,
  type RenderRequest,
} from '@trickstarr/sdk';
import type { BrowserContext, Page, Request, Response, Route } from 'playwright-core';
import { sleep, SourceFailure } from '../../application/network/failure.js';
import type { Attempt } from '../../application/network/governor.js';
import { followActivatedAnchor } from './activated-anchor.js';
import type { AdBlocker } from './ad-blocker.js';
import type { BrowserPool } from './browser-pool.js';
import { abortable, type Dialer } from './dialer.js';
import { openEgressProxy, type EgressProxy } from './egress-proxy.js';
import { failureOf } from './outcome.js';
import { isAllowedUrl, isReadMethod, targetUrl } from './target.js';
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
  readonly onScript?: (host: string, path: string, status: number) => void;
  readonly onStepFailure?: (step: number, phase: 'load' | 'wait' | 'click' | 'destination') => void;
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

interface Traffic {
  /** Requests the page was seen to ask for. The proxy has its own count, which is complete. */
  requests: number;
  bytes: number;
  ads: number;
  denied: number;
  /** Why the render was cut short, if it was. */
  ending: Error | undefined;
  readonly documents: WeakMap<Page, Response>;
  sawDocument: boolean;
  popupOpener: Page | undefined;
  popup: Page | undefined;
  openingDocument: Response | undefined;
  failedStep: number;
  phase: 'load' | 'wait' | 'click' | 'destination';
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
    void context?.close().catch(() => undefined);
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

  async function filter(
    route: Route,
    traffic: Traffic,
    call: RenderCall,
    interactive: boolean,
    proxy: EgressProxy,
  ): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const type = request.resourceType();
    const topNavigation = topDocument(request);
    const scripts = call.browserScripts;
    if (
      interactive &&
      scripts !== undefined &&
      type === 'script' &&
      request.method() === 'GET' &&
      request.redirectedFrom() === null &&
      !request.isNavigationRequest() &&
      url.search === '' &&
      url.hash === ''
    ) {
      const frame = request.frame();
      const document = new URL(frame.url());
      if (
        frame.parentFrame() === null &&
        scripts.some(
          ({ pageHost, host, path }) =>
            isAllowedUrl(document, [pageHost]) &&
            isAllowedUrl(url, [host]) &&
            url.pathname === path,
        )
      ) {
        if ((traffic.requests += 1) <= maxRequests && proxy.approveScript(url)) {
          await route.continue();
        } else {
          await route.abort('blockedbyclient');
        }
        return;
      }
    }
    const adHosts = call.adHosts;
    if (
      interactive &&
      adHosts !== undefined &&
      !topNavigation &&
      isReadMethod(request.method()) &&
      url.hash === ''
    ) {
      let mainHost: string | undefined;
      try {
        const page = owner(request);
        mainHost = page === undefined ? undefined : new URL(page.mainFrame().url()).hostname;
      } catch {
        mainHost = undefined;
      }
      if (
        mainHost !== undefined &&
        adHosts.some(
          ({ pageHost, suffix }) =>
            pageHost === mainHost &&
            (url.hostname === suffix || url.hostname.endsWith(`.${suffix}`)),
        )
      ) {
        if ((traffic.requests += 1) <= maxRequests && proxy.approveAd(url)) {
          await route.continue();
        } else {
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

    if (!isAllowedUrl(url, call.allowedHosts) || !isReadMethod(request.method())) {
      traffic.denied += 1;
    } else if (UNNEEDED_TYPES.has(type) || (traffic.requests += 1) > maxRequests) {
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
      // Chromium can report the first navigation before it reports a new popup's frame.
      return request.resourceType() === 'document';
    }
  }

  async function prepare(
    context: BrowserContext,
    traffic: Traffic,
    call: RenderCall,
    interactive: boolean,
    proxy: EgressProxy,
  ): Promise<Page> {
    await context.route('**/*', (route) =>
      filter(route, traffic, call, interactive, proxy).catch(() =>
        route.abort().catch(() => undefined),
      ),
    );
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    await context.addInitScript({ content: DISABLE_PEER_APIS });

    const initial = await context.newPage();
    // Context-level events also catch the opening request of a popup and its redirects.
    context.on('request', (request) => {
      if (request.redirectedFrom() !== null) traffic.requests += 1;
      if (!topDocument(request) || (!interactive && owner(request) !== initial)) return;
      if (isAllowedUrl(new URL(request.url()), call.allowedHosts) && isReadMethod(request.method()))
        return;
      end(context, traffic, escaped());
    });
    context.on('response', (response) => {
      const status = response.status();
      const url = new URL(response.url());
      if (!topDocument(response.request())) {
        if (
          response.request().resourceType() === 'script' &&
          call.browserScripts?.some(
            ({ host, path }) => host === url.hostname && path === url.pathname,
          )
        ) {
          call.onScript?.(url.hostname, url.pathname, status);
        }
        return;
      }
      const { hostname } = url;
      if (interactive && call.allowedHosts.includes(hostname)) {
        call.onDocument?.(traffic.failedStep, hostname, status);
      }
      if (status >= 300 && status < 400) return;
      const page = owner(response.request());
      if (!interactive && page !== initial) return;
      // A popup's first response can predate the Page and will be associated after the click.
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
      // A refusal after a redirect or click must stop the session before the next action.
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
          if (!isAllowedUrl(new URL(frame.url()), call.allowedHosts))
            end(context, traffic, escaped());
        });
      }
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
        .catch(() => undefined);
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

  /** The markup now in the page, unless the source refused the document it belongs to. */
  async function read(page: Page, traffic: Traffic, first: Response) {
    let source: Response;
    let html: string;
    do {
      source = traffic.documents.get(page) ?? first;
      html = await page.content();
    } while (source !== (traffic.documents.get(page) ?? first));
    const refused = judge(source, html);
    if (refused !== undefined) throw refused;
    return { status: source.status(), html };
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
    return rendered;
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
    const matched = page.locator(`css=${step.click}`);
    const selected = step.index === undefined ? matched : matched.nth(step.index);
    // Bind the action to this document. A navigation detaches the element instead of reselecting it.
    const control = await selected.elementHandle({ timeout: timeout() });
    const source = new URL(page.url());
    if (!expected(source)) throw escaped();
    const link = await control.evaluate((element) => {
      const anchor = element.closest('a[href], area[href]');
      return anchor === null
        ? null
        : {
            href: anchor.getAttribute('href') ?? '',
            base: anchor.baseURI,
            download: anchor.hasAttribute('download'),
          };
    });
    if (link === null) {
      if (linkMustLeadTo !== undefined) throw escaped();
    } else {
      if (link.download || !URL.canParse(link.href, link.base)) throw escaped();
      const href = new URL(link.href, link.base);
      if (
        redirect !== undefined &&
        linkMustLeadTo !== undefined &&
        destination(redirect)(href) &&
        href.hash === '' &&
        href.href.length <= 8192
      ) {
        await followActivatedAnchor(
          page,
          control,
          redirect.anchor,
          href,
          source,
          timeout,
          async () => {
            const next = await redirect.proxy.redirectOnce(href, redirect.host, clock, userAgent);
            if (!linkMustLeadTo(next)) throw escaped();
            return next;
          },
        );
        return page;
      }
      if (!isAllowedUrl(href, allowedHosts) || linkMustLeadTo?.(href) === false) throw escaped();
    }
    if (step.popup !== true) {
      await control.click({ timeout: timeout() });
      return page;
    }

    // Arm the popup only once the published control is actionable.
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
        const loaded = new URL(next.url());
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
  }

  function destination({ host, pathPrefix }: BrowserStep['destination']): (url: URL) => boolean {
    const descendants = pathPrefix?.endsWith('/') === false ? pathPrefix + '/' : pathPrefix;
    return (url) =>
      isAllowedUrl(url, [host]) &&
      (descendants === undefined ||
        url.pathname === pathPrefix ||
        url.pathname.startsWith(descendants));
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
    if (atFinal(new URL(page.url()))) return;

    const response = traffic.documents.get(page);
    if (response === undefined)
      throw new ProviderError('PARSE_FAILED', 'No intermediate document followed the click');
    const rendered = await read(page, traffic, response);
    if (Buffer.byteLength(rendered.html) > maxResponseBytes) throw tooLarge();

    // An automatic navigation may still occur from a document that offers a manual fallback.
    const shouldClick = await Promise.race([
      page.waitForURL(atFinal, { waitUntil: 'load', timeout: timeout() }).then(() => false),
      page
        .waitForSelector(`css=${via.click}`, { state: 'visible', strict: true, timeout: timeout() })
        .then(() => true),
    ]);
    if (!shouldClick || atFinal(new URL(page.url()))) return;

    traffic.phase = 'click';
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
  }

  async function finishStep(
    page: Page,
    step: BrowserStep,
    traffic: Traffic,
    timeout: () => number,
  ): Promise<RenderedPage> {
    const { waitForSelector } = step.destination;
    const atDestination = destination(step.destination);

    await page.waitForURL(atDestination, { waitUntil: 'load', timeout: timeout() });
    const response = traffic.documents.get(page);
    if (response === undefined)
      throw new ProviderError('PARSE_FAILED', 'No loaded document followed the click');
    await read(page, traffic, response);
    if (waitForSelector !== undefined) {
      await page.waitForSelector(`css=${waitForSelector}`, {
        state: 'visible',
        timeout: timeout(),
      });
    }
    const rendered = await read(page, traffic, response);
    if (!atDestination(new URL(page.url()))) throw escaped();
    if (Buffer.byteLength(rendered.html) > maxResponseBytes) throw tooLarge();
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
      documents: new WeakMap(),
      sawDocument: false,
      popupOpener: undefined,
      popup: undefined,
      openingDocument: undefined,
      failedStep: 0,
      phase: 'load',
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
      admit: (host, signal) => call.pace(host, signal),
      onExhausted: (reason) => {
        end(opened, traffic, reason);
      },
      ...(interactive
        ? {
            session: {
              ...(call.browserScripts === undefined ? {} : { scripts: call.browserScripts }),
              ...(call.adHosts === undefined ? {} : { adHosts: call.adHosts }),
              cookies: async (url, signal) => {
                if (opened === undefined) return new Set();
                const { hostname } = new URL(url);
                const cookies = await abortable(opened.cookies(url), signal);
                return new Set(
                  cookies
                    .filter(({ domain }) => domain === hostname)
                    .map(({ name, value }) => `${name}=${value}`),
                );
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
            let rendered = await load(page, url, request, traffic, timeout);
            let expected = (current: URL) =>
              isAllowedUrl(current, [url.hostname]) && current.pathname === url.pathname;
            for (const step of steps ?? []) {
              traffic.failedStep += 1;
              if (step.minDelayMs !== undefined) {
                traffic.phase = 'wait';
                await sleep(step.minDelayMs, call.signal);
              }
              traffic.phase = 'click';
              const previous = page;
              page = await click(page, step, traffic, expected, call.allowedHosts, timeout);
              traffic.phase = 'destination';
              await passIntermediate(page, step, traffic, call, proxy, timeout);
              traffic.phase = 'destination';
              rendered = await finishStep(page, step, traffic, timeout);
              expected = destination(step.destination);
              // A finished popup replaces the document that opened it.
              if (page !== previous) await previous.close();
            }
            if (traffic.ending !== undefined) throw traffic.ending;
            return rendered;
          } catch (error) {
            throw explain(error, traffic, proxy);
          }
        },
      );
    } catch (error) {
      if (interactive) call.onStepFailure?.(traffic.failedStep, traffic.phase);
      throw error;
    } finally {
      call.onBlocked({ ads: traffic.ads, denied: traffic.denied + proxy.denied });
      await proxy.close();
    }
  }
  return { render: run, interact: run };
}
