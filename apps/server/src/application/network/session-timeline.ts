export const SESSION_PHASES = ['load', 'wait', 'click', 'destination'] as const;
export type SessionPhase = (typeof SESSION_PHASES)[number];

/** Enough for eight steps with redirects. */
export const SESSION_EVENT_LIMIT = 32;
const SESSION_LIMIT = 100;

/** A document that answered, or where a session ended without one. Nothing else about it may be kept. */
export interface SessionEvent {
  /** Zero for the first page. */
  readonly step: number;
  readonly phase: SessionPhase;
  /** A declared host. */
  readonly host: string;
  /** `null` if the session failed here. */
  readonly status: number | null;
  /** Since the event before it, or since the session started. */
  readonly durationMs: number;
}

/** Keeps the last session of each provider in memory. */
export function createSessionTimelines() {
  const latest = new Map<string, readonly SessionEvent[]>();
  return {
    record: (providerId: string, events: readonly SessionEvent[]): void => {
      latest.delete(providerId);
      latest.set(
        providerId,
        // Field by field, so that nothing else gets here by accident.
        events.slice(-SESSION_EVENT_LIMIT).map(({ step, phase, host, status, durationMs }) => ({
          ...{ step, phase, host, status },
          durationMs: Math.max(0, Math.round(durationMs)),
        })),
      );
      const [oldest] = latest.keys();
      if (latest.size > SESSION_LIMIT && oldest !== undefined) latest.delete(oldest);
    },
    of: (providerId: string): readonly SessionEvent[] | undefined => latest.get(providerId),
  };
}
