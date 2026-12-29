import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createFakeClock, createFakeLogger } from '@trickstarr/provider-testing';
import type { ProviderManifestInput } from '@trickstarr/sdk';
import {
  createCounters,
  createPluginManager,
  createPluginRunner,
  createProviderCalls,
  DEFAULT_PLUGIN_STORE,
  DEFAULT_SEARCH,
  DRAIN_GRACE_MS,
  implementationOf,
  openFilesystemPluginStore,
  PluginManagementError,
  type ActivePlugin,
  type InstallRequest,
  type PluginPackage,
  type PluginFailure,
  type PluginFailureCode,
  type PluginManagerOptions,
  type PluginProcess,
  type PluginStore,
  type PluginStoreLimits,
  type PluginStoreMode,
  type StartedPlugin,
} from '@trickstarr/server';
import { contentHasher } from '../../src/infrastructure/content-hasher.js';
import {
  createFakeExecutor,
  fakeEntry,
  type FakeProvider,
} from '../../../../tests/support/fake-executor.js';
import { sha256 } from '../../../../tests/support/plugin-directory.js';
import { recordRun } from '../../../../tests/support/plugin-runs.js';
import { sampleManifestInput } from '../../../../tests/support/sample-provider.js';

export { executed, forgetRuns } from '../../../../tests/support/plugin-runs.js';

export function pluginPackage(
  overrides: Partial<ProviderManifestInput> = {},
  extra = '',
): PluginPackage & { readonly digests: { manifestSha256: string; artifactSha256: string } } {
  const manifest = Buffer.from(JSON.stringify({ ...sampleManifestInput, ...overrides }));
  const { id, version } = { ...sampleManifestInput, ...overrides };
  const artifact = Buffer.from(`${recordRun(`${id}@${version}`)}// ${extra}
export default { manifest: ${manifest.toString()}, search() {}, resolve() {}, health() {} };`);
  const digests = { manifestSha256: sha256(manifest), artifactSha256: sha256(artifact) };
  return { manifest, artifact, digests };
}

export function installRequest(
  overrides: Partial<ProviderManifestInput> = {},
  extra = '',
): InstallRequest {
  const { manifest, artifact } = pluginPackage(overrides, extra);
  return {
    files: { manifest, artifact },
    source: { type: 'local' },
    approval: { trusted: true },
  };
}

export interface FakePluginProcess extends PluginProcess {
  readonly plugin: ActivePlugin;
  closed: boolean;
  up: boolean;
  /** Ends it for good, as after too many failures. */
  giveUp(code: PluginFailureCode): void;
}

function fakeProcess(plugin: ActivePlugin): FakePluginProcess {
  let giveUp: (code: PluginFailureCode) => void = () => undefined;
  const failed = new Promise<PluginFailureCode>((resolve) => {
    giveUp = resolve;
  });
  const process: FakePluginProcess = {
    plugin,
    closed: false,
    up: true,
    failed,
    giveUp: (code) => {
      process.up = false;
      giveUp(code);
    },
    status: () => ({ up: process.up, restarts: 0, residentBytes: null }),
    close: () => {
      process.closed = true;
      return Promise.resolve();
    },
  };
  return process;
}

/** A temporary data directory. Every `open` stands for a process of its own, which starts after the last has ended. */
export function dataDirectory() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'trickstarr-data-')));
  const root = join(base, 'data');
  mkdirSync(root);
  const clock = createFakeClock();
  let owner: PluginStore | undefined;
  return {
    /** Holds the data directory; a place for files outside it. */
    base,
    root,
    clock,
    lockfile: join(root, 'plugins.lock.json'),
    async open({
      active = [],
      failed = [],
      behavior = {},
      start = () => Promise.resolve(),
      check,
      safeMode = false,
      mode,
      wrapStore = (inner) => inner,
      limits = {},
      sdkVersion,
    }: {
      /** What the start of the server has put into service. */
      active?: readonly ActivePlugin[];
      /** What it could not start. */
      failed?: readonly PluginFailure[];
      /** What every plugin does. */
      behavior?: Omit<FakeProvider, 'manifest' | 'enabled'>;
      /** Takes the place of the start of a process, which succeeds at once unless set. */
      start?: (plugin: ActivePlugin, signal: AbortSignal) => Promise<void>;
      check?: PluginManagerOptions['check'];
      safeMode?: boolean;
      mode?: PluginStoreMode;
      /** Lets the store fail for the manager. */
      wrapStore?: (store: PluginStore) => PluginStore;
      limits?: Partial<PluginStoreLimits>;
      sdkVersion?: string;
    } = {}) {
      const logger = createFakeLogger();
      await owner?.close();
      const store = await openFilesystemPluginStore({ directory: root, logger });
      owner = store;
      const fakeOf = (plugin: ActivePlugin): FakeProvider => ({
        ...behavior,
        manifest: { id: plugin.id, version: plugin.version },
        implementation: implementationOf(plugin),
      });
      const executor = createFakeExecutor(...active.map(fakeOf));
      const processes: FakePluginProcess[] = [];
      const run = (plugin: ActivePlugin): StartedPlugin => {
        const process = fakeProcess(plugin);
        processes.push(process);
        return {
          plugin,
          process,
          publish: () => executor.activate(fakeEntry(fakeOf(plugin)), DRAIN_GRACE_MS),
        };
      };
      const calls = createProviderCalls({
        executor,
        clock,
        instrumentation: createCounters(),
        limits: DEFAULT_SEARCH,
      });
      const runner = createPluginRunner({
        initial: { running: active.map(run), failed },
        logger,
        runtime: {
          start: async (plugin, signal) => {
            await start(plugin, signal);
            return run(plugin);
          },
          retire: (id) => executor.retire(id, DRAIN_GRACE_MS),
          suspend: (id) => {
            void executor.drain(id, 0);
          },
          activeCalls: (id) =>
            [...executor.providers(), ...executor.leaving()]
              .filter(({ manifest }) => manifest.id === id)
              .reduce((sum, provider) => sum + provider.active, 0),
        },
      });
      const manager = createPluginManager({
        store: wrapStore(store),
        runner: safeMode ? undefined : runner,
        ...(check === undefined ? {} : { check }),
        ...(mode === undefined ? {} : { mode }),
        limits: { ...DEFAULT_PLUGIN_STORE, ...limits },
        hasher: contentHasher,
        clock,
        logger,
        ...(sdkVersion === undefined ? {} : { sdkVersion }),
      });
      return { store, manager, logger, calls, executor, runner, processes };
    },
    /** The last process has died, so it closes nothing. Whoever calls this has to free its lock. */
    abandon: () => {
      owner = undefined;
    },
    /** Paths of all files. */
    files: () =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => relative(root, join(entry.parentPath, entry.name)))
        .sort(),
    state: () => JSON.parse(readFileSync(join(root, 'plugins.lock.json'), 'utf8')) as unknown,
    remove: () => {
      void owner?.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

/** The reason of an expected rejection. */
export async function reasonOf(work: Promise<unknown>): Promise<string> {
  const error: unknown = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof PluginManagementError)) throw new Error(`unexpected: ${String(error)}`);
  return error.reason;
}
