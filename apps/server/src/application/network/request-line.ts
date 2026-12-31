import { abortError } from './failure.js';

interface Waiter {
  readonly urgent: boolean;
  start(): void;
}

/**
 * Runs one piece of work at a time, in the order in which it was asked for. What is urgent goes ahead of
 * everything that still waits. Whoever gives up leaves at once.
 */
export function createRequestLine() {
  const waiting: Waiter[] = [];
  let busy = false;

  function next(): void {
    const urgent = waiting.findIndex((waiter) => waiter.urgent);
    const [waiter] = waiting.splice(Math.max(0, urgent), 1);
    busy = waiter !== undefined;
    waiter?.start();
  }

  function enter(urgent: boolean, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortError(signal));
    if (!busy) {
      busy = true;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const leave = () => {
        waiting.splice(waiting.indexOf(waiter), 1);
        reject(abortError(signal));
      };
      const waiter: Waiter = {
        urgent,
        start: () => {
          signal.removeEventListener('abort', leave);
          resolve();
        },
      };
      waiting.push(waiter);
      signal.addEventListener('abort', leave, { once: true });
    });
  }

  return async (urgent: boolean, signal: AbortSignal, work: () => Promise<void>): Promise<void> => {
    await enter(urgent, signal);
    try {
      await work();
    } finally {
      next();
    }
  };
}
