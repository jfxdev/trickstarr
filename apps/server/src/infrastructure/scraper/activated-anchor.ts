import type { ElementHandle, Page } from 'playwright-core';
import { PolicyViolation } from './violation.js';

// Runs in a Chromium isolated world. The source never receives a binding it can call.
// Cancel only this link's native default action, after a real, unmodified click on the pinned node.
const ARM = `(selector, href, source) => {
  const matches = document.querySelectorAll(selector);
  const anchor = matches[0];
  if (matches.length !== 1 || !(anchor instanceof HTMLAnchorElement)) return false;
  const raw = anchor.getAttribute('href');
  if (location.href !== source) return false;
  let clicked = false;
  let changed = false;
  const observer = new MutationObserver(() => { changed = true; });
  observer.observe(anchor, { attributes: true, attributeFilter: ['href', 'target', 'download', 'ping', 'onclick', 'aria-disabled', 'disabled'] });

  const intact = () => {
    changed ||= observer.takeRecords().length > 0;
    const target = (anchor.getAttribute('target') || '').toLowerCase();
    return !changed && anchor.isConnected && anchor.ownerDocument === document &&
      location.href === source && window === window.top &&
      raw !== null && anchor.getAttribute('href') === raw && anchor.href === href &&
      !document.querySelector('base[href], base[target]') &&
      (target === '' || target === '_self') &&
      !['download', 'ping', 'onclick', 'disabled'].some(name => anchor.hasAttribute(name)) &&
      anchor.getAttribute('aria-disabled')?.toLowerCase() !== 'true';
  };
  if (!intact()) {
    observer.disconnect();
    return false;
  }

  const capture = event => {
    const prevented = event.defaultPrevented;
    event.preventDefault();
    if (!event.composedPath().includes(anchor)) return;
    if (prevented || !event.isTrusted || event.view !== window || event.button !== 0 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !intact()) return;
    if (clicked) changed = true;
    clicked = true;
  };
  window.addEventListener('click', capture, true);
  globalThis.trickstarrActivation = {
    valid: () => clicked && intact(),
    clear: () => {
      observer.disconnect();
      window.removeEventListener('click', capture, true);
      delete globalThis.trickstarrActivation;
    },
  };
  return true;
}`;

/**
 * Carries a normal anchor activation across a checked redirect without admitting the
 * intermediate host or its document to Chromium. CDP binds the guard to this top-frame document.
 */
export async function followActivatedAnchor(
  page: Page,
  control: ElementHandle,
  selector: string,
  href: URL,
  source: URL,
  timeout: () => number,
  resolve: () => Promise<URL>,
): Promise<void> {
  await control.click({ trial: true, timeout: timeout() });
  const cdp = await page.context().newCDPSession(page);
  let contextId: number | undefined;
  const refused = () =>
    new PolicyViolation('The published redirect anchor was not activated intact');
  try {
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const world = await cdp.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: 'trickstarr-scoped-anchor',
    });
    contextId = world.executionContextId;
    const evaluate = async (expression: string): Promise<boolean> => {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        contextId: world.executionContextId,
        returnByValue: true,
      });
      return result.exceptionDetails === undefined && result.result.value === true;
    };
    if (
      !(await evaluate(
        `(${ARM})(${JSON.stringify(selector)}, ${JSON.stringify(href.href)}, ${JSON.stringify(source.href)})`,
      ))
    ) {
      throw refused();
    }
    await control.click({ timeout: timeout() });
    if (!(await evaluate('globalThis.trickstarrActivation?.valid()'))) throw refused();
    const next = await resolve();
    if (!(await evaluate('globalThis.trickstarrActivation?.valid()'))) throw refused();
    // The destination still enters the normal proxy, including its own DNS and request budget checks.
    await page.goto(next.href, { waitUntil: 'commit', timeout: timeout() });
  } finally {
    if (contextId !== undefined) {
      await cdp
        .send('Runtime.evaluate', {
          expression: 'globalThis.trickstarrActivation?.clear()',
          contextId,
        })
        .catch(() => undefined);
    }
    await cdp.detach().catch(() => undefined);
  }
}
