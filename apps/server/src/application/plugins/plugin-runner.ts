import type { Logger } from '@trickstarr/sdk';
import type {
  ActivePlugin,
  PluginFailureCode,
  PluginLifecycleState,
  PluginState,
} from '../../domain/managed-plugin.js';
import { PluginLoadError, type PluginProcess, type PluginProcessStatus } from '../ports.js';
import { activationOf, sameContent } from './state.js';

/** A plugin whose code runs. It serves nobody before it is published. */
export interface StartedPlugin {
  readonly plugin: ActivePlugin;
  readonly process: PluginProcess;
  /**
   * Puts it into service at once, in the place of the one with the same ID. Settles when that one has no calls left,
   * which takes a bounded time.
   */
  publish(): Promise<void>;
}

/** What the runner may do with running plugins. Nobody else gets it, so nobody else can start or stop one. */
export interface PluginRuntime {
  /** Checks files, manifest, SDK and configuration, and starts the code. Rejects with `PluginLoadError`, also when the signal aborts. */
  start(plugin: ActivePlugin, signal: AbortSignal): Promise<StartedPlugin>;
  /** Takes it out of service at once. Settles when it has no calls left, which takes a bounded time. */
  retire(id: string): Promise<void>;
  /** Refuses calls to a plugin that does not run any more, but still names it, so that searches say what is missing. */
  suspend(id: string): void;
  /** Calls that are being waited for, those of a version that has been replaced included. */
  activeCalls(id: string): number;
}

export interface PluginFailure {
  readonly plugin: ActivePlugin;
  readonly code: PluginFailureCode;
}

/** A plugin that the start of the server went on without. */
export interface InitialFailure extends PluginFailure {
  /** Whether the executor knows it, so that searches say that it is missing. */
  readonly listed: boolean;
}

/** What the start of the server has done already. */
export interface InitialPlugins {
  readonly running: readonly StartedPlugin[];
  readonly failed: readonly InitialFailure[];
}

export interface PluginRunnerOptions {
  readonly runtime: PluginRuntime;
  readonly initial: InitialPlugins;
  readonly logger: Logger;
}

/** What the runner does with one plugin. */
export interface PluginServiceView {
  readonly state: PluginLifecycleState;
  /** The version that serves. */
  readonly active: ActivePlugin | null;
  /** Why the desired version does not serve. */
  readonly failure: PluginFailureCode | null;
  readonly activeCalls: number;
}

/**
 * Makes the plugins run that the committed state wants. It only follows: what is desired is decided and stored elsewhere.
 * See ADR 035.
 */
export interface PluginRunner {
  /**
   * Takes note of a committed state, and starts and stops what differs, without waiting for it. A state that comes later
   * overrides one that is still being put into effect. A version that could not be started is only tried again if `retry` names it.
   */
  apply(state: PluginState, retry?: string): void;
  /** Counts the states that were applied, to notice that one read earlier is out of date. */
  revision(): number;
  /** Settles once no version of the plugin is being started. Does not wait for calls to end. */
  settled(id: string): Promise<void>;
  view(id: string): PluginServiceView;
  /** For the metrics: every plugin that is on. */
  processes(): readonly (PluginProcessStatus & { readonly id: string })[];
  /** Plugins that are not wanted any more and are finishing their calls. */
  leaving(): readonly ActivePlugin[];
  /** Ends every process at once, and waits for that. Nothing is started any more. */
  close(): Promise<void>;
}

interface Start {
  readonly plugin: ActivePlugin;
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

/** Everything there is about one ID. */
interface Unit {
  wanted: ActivePlugin | undefined;
  running: StartedPlugin | undefined;
  starting: Start | undefined;
  failure: PluginFailure | undefined;
  /** Whether the executor knows it. */
  listed: boolean;
}

export function createPluginRunner(options: PluginRunnerOptions): PluginRunner {
  const { runtime, initial, logger } = options;
  const units = new Map<string, Unit>();
  /** Every process that has been started and not ended. */
  const alive = new Set<StartedPlugin>();
  /** By process, because one ID can have several on their way out. */
  const departing = new Set<ActivePlugin>();
  let revision = 0;
  let closed = false;

  const unitOf = (id: string): Unit => {
    const known = units.get(id);
    if (known !== undefined) return known;
    const unit: Unit = {
      wanted: undefined,
      running: undefined,
      starting: undefined,
      failure: undefined,
      listed: false,
    };
    units.set(id, unit);
    return unit;
  };

  const end = async (started: StartedPlugin): Promise<void> => {
    await started.process.close();
    alive.delete(started);
  };

  /** Keeps an eye on a plugin from its start on. */
  const watch = (started: StartedPlugin): void => {
    alive.add(started);
    const { plugin, process } = started;
    void process.failed.then((code) => {
      const unit = units.get(plugin.id);
      // One that has been replaced is on its way out anyway.
      if (unit?.running !== started) return;
      unit.running = undefined;
      // If another version could not be started before, that is what the operator has to know.
      unit.failure ??= { plugin, code };
      runtime.suspend(plugin.id);
      void end(started);
    });
  };

  const publish = (unit: Unit, started: StartedPlugin): void => {
    const before = unit.running;
    unit.running = started;
    unit.failure = undefined;
    unit.listed = true;
    const { id, version } = started.plugin;
    logger.info('plugin in service', { pluginId: id, version });
    void started.publish().then(async () => {
      if (before !== undefined) await end(before);
    });
  };

  const start = (unit: Unit, plugin: ActivePlugin): void => {
    const controller = new AbortController();
    const { signal } = controller;
    const { id: pluginId, version } = plugin;
    const run = async (): Promise<void> => {
      try {
        const started = await runtime.start(plugin, signal);
        // No waiting between this look and the publication.
        if (signal.aborted) {
          alive.add(started);
          await end(started);
          return;
        }
        unit.starting = undefined;
        watch(started);
        publish(unit, started);
      } catch (error) {
        if (signal.aborted) return;
        unit.starting = undefined;
        const code = error instanceof PluginLoadError ? error.code : 'PROCESS_FAILED';
        unit.failure = { plugin, code };
        logger.error('plugin could not be started', {
          ...{ pluginId, version, code },
          reason: error instanceof PluginLoadError ? error.reason : 'unexpected failure',
        });
      }
    };
    unit.failure = undefined;
    // Registered first, because `run` looks at it when it ends.
    let done: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      done = resolve;
    });
    unit.starting = { plugin, controller, done: settled };
    void run().finally(done);
  };

  const abort = (unit: Unit): void => {
    unit.starting?.controller.abort();
    unit.starting = undefined;
  };

  const retire = (id: string, unit: Unit): void => {
    abort(unit);
    units.delete(id);
    if (!unit.listed) return;
    const { running } = unit;
    if (running !== undefined) departing.add(running.plugin);
    void runtime.retire(id).then(async () => {
      if (running === undefined) return;
      await end(running);
      departing.delete(running.plugin);
      logger.info('plugin stopped', { pluginId: id, version: running.plugin.version });
    });
  };

  const follow = (id: string, wanted: ActivePlugin | undefined, retry: boolean): void => {
    if (wanted === undefined) {
      const unit = units.get(id);
      if (unit !== undefined) retire(id, unit);
      return;
    }
    const unit = unitOf(id);
    unit.wanted = wanted;
    const isWanted = (plugin: ActivePlugin | undefined) =>
      plugin !== undefined && sameContent(plugin, wanted) && plugin.version === wanted.version;
    if (isWanted(unit.running?.plugin)) {
      abort(unit);
      unit.failure = undefined;
      return;
    }
    if (isWanted(unit.starting?.plugin)) return;
    if (isWanted(unit.failure?.plugin) && !retry) return;
    abort(unit);
    start(unit, wanted);
  };

  for (const started of initial.running) {
    const unit = unitOf(started.plugin.id);
    Object.assign(unit, { wanted: started.plugin, running: started, listed: true });
    watch(started);
  }
  for (const { plugin, code, listed } of initial.failed) {
    Object.assign(unitOf(plugin.id), { wanted: plugin, failure: { plugin, code }, listed });
  }

  const stateOf = ({ wanted, running, starting, failure }: Unit): PluginLifecycleState => {
    if (running !== undefined) {
      if (wanted === undefined || !sameContent(running.plugin, wanted)) return 'version-pending';
      return running.process.status().up ? 'active' : 'activation-pending';
    }
    return starting === undefined && failure !== undefined ? 'failed' : 'activation-pending';
  };

  return Object.freeze<PluginRunner>({
    apply: (state, retry) => {
      if (closed) return;
      revision += 1;
      const wanted = new Map(activationOf(state).map((plugin) => [plugin.id, plugin]));
      for (const id of new Set([...units.keys(), ...wanted.keys()])) {
        follow(id, wanted.get(id), id === retry);
      }
    },
    revision: () => revision,
    settled: async (id) => {
      for (;;) {
        const starting = units.get(id)?.starting;
        if (starting === undefined) return;
        await starting.done;
      }
    },
    view: (id) => {
      const unit = units.get(id);
      const activeCalls = runtime.activeCalls(id);
      if (unit === undefined) {
        const leaves = [...departing].some((plugin) => plugin.id === id);
        return {
          state: leaves ? 'draining' : 'disabled',
          active: null,
          failure: null,
          activeCalls,
        };
      }
      return {
        state: stateOf(unit),
        active: unit.running?.plugin ?? null,
        failure: unit.failure?.code ?? null,
        activeCalls,
      };
    },
    processes: () =>
      [...units].map(([id, { running }]) => ({
        id,
        ...(running?.process.status() ?? { up: false, restarts: 0, residentBytes: null }),
      })),
    leaving: () => [...departing].filter(({ id }) => !units.has(id)),
    close: async () => {
      closed = true;
      const starts = [...units.values()].flatMap(({ starting }) => starting?.done ?? []);
      for (const unit of units.values()) abort(unit);
      await Promise.all([...starts, ...[...alive].map(end)]);
    },
  });
}
