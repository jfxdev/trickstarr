export interface ResolutionSettings {
  /** Explicit resolve deadline, including admission. Undefined selects a transport default. */
  readonly providerTimeoutMs?: number;
  /** How long the ID of a release can be resolved. */
  readonly referenceTtlSeconds: number;
}

/** Long enough to come back to a result on the same day. */
export const DEFAULT_RESOLUTION: ResolutionSettings = Object.freeze({
  referenceTtlSeconds: 86_400,
});

/** The most an operator may configure. */
export const RESOLUTION_CEILINGS = Object.freeze({
  providerTimeoutMs: 60_000,
  referenceTtlSeconds: 604_800,
});

export const DEFAULT_BROWSER_RESOLUTION_TIMEOUT_MS = 50_000;
