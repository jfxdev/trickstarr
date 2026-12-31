import type { AdHost } from '@trickstarr/sdk';
import { PolicyViolation } from './violation.js';

/** Fits, with cookies and other headers, into the 16 KiB that Node.js reads as the head of a request. */
export const MAX_TARGET_LENGTH = 8192;

/** Builds the URL of a request. The host cannot change: paths start with one slash. */
export function targetUrl(
  host: string,
  path: string,
  query: Readonly<Record<string, string>> | undefined,
): URL {
  const url = new URL(`https://${host}${path}`);
  if (query !== undefined) url.search = new URLSearchParams(query).toString();
  if (url.href.length > MAX_TARGET_LENGTH) throw new PolicyViolation('The request is too long');
  return url;
}

/** Whether a URL found in a response or a page may be followed. The port is part of the destination. */
export function isAllowedUrl(url: URL, allowedHosts: readonly string[], port = 443): boolean {
  return (
    url.protocol === 'https:' &&
    Number(url.port || 443) === port &&
    url.username === '' &&
    url.password === '' &&
    allowedHosts.includes(url.hostname)
  );
}

/** Whether an approval covers a host: exactly the one it names, or a suffix and what is below it. */
export function coversAdHost(ad: AdHost, hostname: string): boolean {
  return 'host' in ad
    ? hostname === ad.host
    : hostname === ad.suffix || hostname.endsWith(`.${ad.suffix}`);
}

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** Whether a page may send a request with this method. A render only ever reads. */
export function isReadMethod(method: string): boolean {
  return READ_METHODS.has(method);
}
