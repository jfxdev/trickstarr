/** What the server puts up with from the process of a plugin. ADR 035 has the reasons. */
export interface ProcessLimits {
  /** From the start of the process until the plugin has been imported. */
  readonly startMs: number;
  /** Time between two looks at the process. */
  readonly checkMs: number;
  /** Looks without an answer after which it counts as blocked. */
  readonly missedChecks: number;
  /** Heap of JavaScript. Buffers are not part of it. */
  readonly heapMegabytes: number;
  /** All of its memory. Checked where `/proc` tells it. */
  readonly residentBytes: number;
  readonly openRequests: number;
  readonly logLinesPerCall: number;
  readonly messagesPerSecond: number;
  readonly messageBurst: number;
  readonly bytesPerSecond: number;
  readonly byteBurst: number;
  /** What may wait until the plugin reads it. */
  readonly unreadBytes: number;
  /** Calls that were given up and have not returned for `lostCallMs`, after which it is replaced. */
  readonly lostCalls: number;
  readonly lostCallMs: number;
  /** Waits before it is started again after a failure. One more failure within `restartWindowMs` ends that. */
  readonly restartDelaysMs: readonly number[];
  readonly restartWindowMs: number;
}

const MIB = 1024 * 1024;

export const PROCESS_LIMITS: ProcessLimits = Object.freeze({
  startMs: 10_000,
  checkMs: 2000,
  missedChecks: 5,
  heapMegabytes: 128,
  residentBytes: 384 * MIB,
  openRequests: 256,
  logLinesPerCall: 1000,
  messagesPerSecond: 2000,
  messageBurst: 10_000,
  bytesPerSecond: 16 * MIB,
  byteBurst: 64 * MIB,
  unreadBytes: 64 * MIB,
  lostCalls: 4,
  lostCallMs: 10_000,
  restartDelaysMs: Object.freeze([1000, 2000, 4000, 8000, 16_000]),
  restartWindowMs: 600_000,
});
