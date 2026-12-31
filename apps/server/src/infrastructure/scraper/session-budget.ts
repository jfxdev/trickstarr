/** What the pages of one session may load of one kind, within what the session may load at all. */
export interface LaneBudget {
  readonly requests: number;
  readonly bytes: number;
  /** Requests at once, waiting for the rate limit included. */
  readonly inFlight: number;
}

export interface SessionBudget {
  /** Everything but the documents of windows, all kinds together. The rest is left for documents. */
  readonly resources: number;
  readonly script: LaneBudget & {
    /** For each declared script. */
    readonly each: { readonly requests: number; readonly bytes: number };
  };
  readonly ad: LaneBudget;
}

/** Eight steps with a few redirects each. */
const MOST_DOCUMENTS = 32;
// Chromium opens at most 32 connections to one proxy. Together these leave some for documents.
const SCRIPTS_IN_FLIGHT = 8;
const ADS_IN_FLIGHT = 16;
/** A script may load again with each document, as nothing is cached. */
const LOADS_OF_A_SCRIPT = 10;
const BYTES_OF_A_SCRIPT = 2 * 1024 * 1024;

const share = (whole: number, part: number) => Math.max(1, Math.floor(whole * part));

/** Fixed parts of the limits of a render, so they are finite and follow what the operator configures. */
export function sessionBudget(maxRequests: number, maxBytes: number): SessionBudget {
  const scriptBytes = share(maxBytes, 0.2);
  const scriptRequests = share(maxRequests, 0.3);
  return {
    resources: maxRequests - Math.min(MOST_DOCUMENTS, Math.floor(maxRequests / 4)),
    script: {
      requests: scriptRequests,
      bytes: scriptBytes,
      inFlight: SCRIPTS_IN_FLIGHT,
      each: {
        requests: Math.min(LOADS_OF_A_SCRIPT, scriptRequests),
        bytes: Math.min(BYTES_OF_A_SCRIPT, scriptBytes),
      },
    },
    ad: {
      requests: share(maxRequests, 0.4),
      bytes: share(maxBytes, 0.3),
      inFlight: ADS_IN_FLIGHT,
    },
  };
}
