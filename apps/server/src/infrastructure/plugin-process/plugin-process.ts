import type { Logger, Provider, ProviderContext } from '@trickstarr/sdk';
import {
  ProviderError,
  type InteractiveRequest,
  type RenderRequest,
  type ScraperRequest,
} from '@trickstarr/sdk';
import { PluginLoadError, type PluginProcess } from '../../application/ports.js';
import type { PluginFailureCode } from '../../domain/managed-plugin.js';
import { connect, type CallContext, type Connection, type Ready } from './connection.js';
import { PROCESS_LIMITS, type ProcessLimits } from './limits.js';
import type { Operation } from './protocol.js';
import { spawnPluginProcess, type Spawner } from './spawn.js';

export interface PluginProcessOptions {
  readonly id: string;
  /** Verified bytes. */
  readonly artifact: Uint8Array;
  /** Reads and verifies them again, for another start. */
  readonly reload: () => Promise<Uint8Array>;
  /** Of the server. The plugin gets the logger of its context. */
  readonly logger: Logger;
  readonly limits?: ProcessLimits;
  readonly spawner?: Spawner;
}

export interface SupervisedPlugin extends PluginProcess {
  /**
   * Starts the process and returns what stands in for the provider here: an object that passes calls on. Without the methods
   * of a provider, if the plugin lacks one. Rejects with `PluginLoadError`, and then nothing runs any more.
   */
  load(): Promise<unknown>;
}

type Method = (...args: readonly unknown[]) => Promise<unknown>;

/**
 * What a plugin may ask the server for. A new operation of the scraper needs one more line. Its arguments come from the plugin:
 * the scraper and the cache check them.
 */
function offersOf({ scraper, cache }: ProviderContext): ReadonlyMap<string, Method> {
  const interact = scraper.interact?.bind(scraper);
  return new Map<string, Method>([
    ['scraper.fetch', (request) => scraper.fetch(request as ScraperRequest)],
    ['scraper.render', (request) => scraper.render(request as RenderRequest)],
    ...(interact === undefined
      ? []
      : ([['scraper.interact', (request) => interact(request as InteractiveRequest)]] satisfies [
          string,
          Method,
        ][])),
    ...(cache === undefined
      ? []
      : ([
          ['cache.get', (key) => cache.get(key as string)],
          [
            'cache.set',
            (key, value, ttl) => cache.set(key as string, value as never, ttl as number),
          ],
          ['cache.delete', (key) => cache.delete(key as string)],
        ] satisfies [string, Method][])),
  ]);
}

/** Runs one plugin in a process of its own, and starts it again after a failure. See ADR 035. */
export function supervisePlugin(options: PluginProcessOptions): SupervisedPlugin {
  const { id, reload, logger, limits = PROCESS_LIMITS, spawner = spawnPluginProcess } = options;
  let artifact: Uint8Array | undefined = options.artifact;
  let connection: Connection | undefined;
  let up = false;
  let closed = false;
  let restarts = 0;
  let failures: number[] = [];
  let timer: NodeJS.Timeout | undefined;
  let giveUp: (code: PluginFailureCode) => void = () => undefined;
  const failed = new Promise<PluginFailureCode>((resolve) => {
    giveUp = resolve;
  });

  async function start(bytes: Uint8Array): Promise<Ready> {
    const { heapMegabytes } = limits;
    const current = connect({ process: spawner({ heapMegabytes }), limits, logger });
    connection = current;
    const ready = await current.load(id, bytes);
    up = true;
    void current.ended.then((failure) => {
      up = false;
      recover(failure);
    });
    return ready;
  }

  function recover({ code, reason }: PluginLoadError): void {
    if (closed) return;
    const now = performance.now();
    failures = [...failures.filter((at) => now - at < limits.restartWindowMs), now];
    const delay = limits.restartDelaysMs[failures.length - 1];
    if (delay === undefined) {
      logger.error('plugin is out of service after too many failures', { code, reason });
      giveUp(code);
      return;
    }
    logger.warn('plugin process has ended and will be started again', {
      code,
      reason,
      delayMs: delay,
    });
    timer = setTimeout(() => {
      void restart();
    }, delay);
  }

  async function restart(): Promise<void> {
    let bytes: Uint8Array;
    try {
      bytes = await reload();
    } catch {
      recover(new PluginLoadError('FILES_INVALID', 'its files are not the verified ones'));
      return;
    }
    if (closed) return;
    restarts += 1;
    try {
      const { complete } = await start(bytes);
      // The same bytes as before, so this takes a plugin that is not the same each time.
      if (!complete) connection?.kill();
      else logger.info('plugin process has been started again');
    } catch (error) {
      if (!(error instanceof PluginLoadError)) throw error;
      recover(error);
    }
  }

  const pass = (operation: Operation, argument: unknown, context: ProviderContext) => {
    if (connection === undefined || !up) {
      // Not a word about the source: it was not asked.
      return Promise.reject(new ProviderError('UNAVAILABLE', 'The plugin is being started again'));
    }
    const { config, signal, deadline, clock, logger: log } = context;
    const lent: CallContext = {
      ...{ config, signal, deadline, logger: log },
      now: clock.now(),
      offers: offersOf(context),
    };
    return connection.call(operation, argument, lent);
  };

  return Object.freeze<SupervisedPlugin>({
    failed,
    status: () => ({ up, restarts, residentBytes: (up && connection?.residentBytes()) || null }),
    load: async () => {
      if (artifact === undefined || closed) throw new Error('The plugin cannot be loaded');
      const bytes = artifact;
      // It can be large, and is needed only once.
      artifact = undefined;
      const { complete, manifest } = await start(bytes);
      if (!complete) return { manifest };
      // Whatever it returns is unknown until the executor has checked it.
      return Object.freeze({
        manifest,
        search: (query, context) => pass('search', query, context),
        resolve: (ref, context) => pass('resolve', ref, context),
        health: (context) => pass('health', undefined, context),
      } as { [Name in keyof Provider]: Name extends 'manifest' ? unknown : Provider[Name] });
    },
    close: async () => {
      closed = true;
      clearTimeout(timer);
      connection?.kill();
      await connection?.ended;
    },
  });
}
