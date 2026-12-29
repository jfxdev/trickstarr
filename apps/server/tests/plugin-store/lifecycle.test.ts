import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { releaseRef } from '@trickstarr/sdk';
import {
  DRAIN_GRACE_MS,
  PluginLoadError,
  PluginManagementError,
  type ActivePlugin,
  type PluginFailureCode,
  type PluginManagementStatus,
  type PluginManager,
  type PluginState,
  type PluginStore,
} from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hang } from '../../../../tests/support/fake-executor.js';
import {
  dataDirectory,
  executed,
  forgetRuns,
  installRequest,
  pluginPackage,
  reasonOf,
} from '../support/plugin-store.js';

let data: ReturnType<typeof dataDirectory>;
beforeEach(() => {
  data = dataDirectory();
  forgetRuns();
});
afterEach(() => {
  vi.useRealTimers();
  // The manager never runs one itself. Here the runner only pretends to.
  expect(executed()).toEqual([]);
  data.remove();
});

const v = (version: string) => installRequest({ version });
const SAMPLE = { id: 'sample', version: '1.0.0' };
const running = (version = '1.0.0'): ActivePlugin => ({
  id: 'sample',
  version,
  ...pluginPackage({ version }).digests,
});
const never = () => new AbortController().signal;

const stateOf = ({ plugins, removed }: PluginManagementStatus): string =>
  plugins[0]?.state ?? (removed[0] === undefined ? 'absent' : `removed ${removed[0].state}`);

type Options = NonNullable<Parameters<typeof data.open>[0]>;

/** A server that was started with 1.0.0 enabled, and has 1.1.0 in its store. */
async function serving(options: Options = {}) {
  const { manager: setup } = await data.open();
  await setup.install(v('1.0.0'));
  await setup.install(v('1.1.0'));
  await setup.enable('sample');
  return data.open({ active: [running()], ...options });
}

/** A start that waits until the test decides about it. */
function gate() {
  const waiting: {
    version: string;
    finish: () => void;
    fail: (code: PluginFailureCode) => void;
  }[] = [];
  const start: NonNullable<Options['start']> = ({ version }, signal) =>
    new Promise((resolve, reject) => {
      const fail = (code: PluginFailureCode) => {
        reject(new PluginLoadError(code, 'injected'));
      };
      waiting.push({ version, finish: resolve, fail });
      signal.addEventListener('abort', () => {
        fail('PROCESS_FAILED');
      });
    });
  const next = async (index = 0) => {
    await vi.waitFor(() => {
      expect(waiting.length).toBeGreaterThan(index);
    });
    return waiting[index] as (typeof waiting)[number];
  };
  return { start, waiting, next };
}

const failing =
  (versions: readonly string[], code: PluginFailureCode = 'IMPORT_FAILED') =>
  ({ version }: ActivePlugin): Promise<void> =>
    versions.includes(version)
      ? Promise.reject(new PluginLoadError(code, 'injected'))
      : Promise.resolve();

describe('states', () => {
  type Command = (manager: PluginManager) => Promise<PluginManagementStatus>;
  const enable: Command = (manager) => manager.enable('sample');
  const disable: Command = (manager) => manager.disable('sample');
  const remove: Command = (manager) => manager.remove('sample');
  const select =
    (version: string): Command =>
    (manager) =>
      manager.selectVersion('sample', version);
  const back: Command = (manager) => manager.rollback('sample', '1.0.0');
  const install: Command = (manager) => manager.install(v('1.0.0'));

  type Step = readonly [Command, state: string, version: string | null];
  it.each<[string, readonly Step[]]>([
    ['enabling again', [[enable, 'active', '1.0.0']]],
    [
      'an update that is taken back',
      [
        [select('1.1.0'), 'active', '1.1.0'],
        [enable, 'active', '1.1.0'],
        [back, 'active', '1.0.0'],
      ],
    ],
    [
      'an update of a disabled plugin',
      [
        [disable, 'disabled', null],
        [select('1.1.0'), 'disabled', null],
        [enable, 'active', '1.1.0'],
      ],
    ],
    [
      'installing after removing',
      [
        [remove, 'absent', null],
        [install, 'disabled', null],
        [enable, 'active', '1.0.0'],
        [disable, 'disabled', null],
      ],
    ],
  ])('follow %s at once', async (_name, steps) => {
    const { manager, calls } = await serving();
    expect(stateOf(await manager.status())).toBe('active');
    for (const [command, state, version] of steps) {
      await command(manager);
      // What had no calls has left as soon as anybody looks.
      const status = await manager.status();
      expect(stateOf(status)).toBe(state);
      expect(status.restartRequired).toBe(false);
      if (status.plugins[0] !== undefined) {
        expect(status.plugins[0]).toMatchObject({ pendingActivation: false, failure: null });
        expect(status.plugins[0].active?.version ?? null).toBe(version);
      }
      expect(calls.providers().map(({ manifest }) => manifest.version)).toEqual(
        version === null ? [] : [version],
      );
    }
  });

  it('say that a version is being started, and which one serves meanwhile', async () => {
    const { start, next } = gate();
    const { manager, calls } = await serving({ start });
    const updating = manager.selectVersion('sample', '1.1.0');
    const starting = await next();
    await expect(manager.status()).resolves.toMatchObject({
      restartRequired: false,
      plugins: [
        {
          state: 'version-pending',
          failure: null,
          active: { version: '1.0.0' },
          pendingActivation: true,
        },
      ],
    });
    expect((await calls.health(SAMPLE, never())).ok).toBe(true);
    starting.finish();
    expect(stateOf(await updating)).toBe('active');

    await manager.disable('sample');
    const enabling = manager.enable('sample');
    const second = await next(1);
    expect(stateOf(await manager.status())).toBe('activation-pending');
    second.finish();
    expect(stateOf(await enabling)).toBe('active');
  });

  it('ask for a restart in safe mode, where nothing is started', async () => {
    const { manager } = await serving({ safeMode: true });
    await expect(manager.status()).resolves.toMatchObject({
      restartRequired: true,
      plugins: [{ state: 'activation-pending', active: null, pendingActivation: true }],
    });
    await expect(manager.disable('sample')).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ state: 'disabled' }],
    });
    await expect(manager.remove('sample')).resolves.toEqual({
      plugins: [],
      removed: [],
      restartRequired: false,
    });
  });

  it('ask for a restart in declarative mode after a failure, because no command can help', async () => {
    const { store } = await serving();
    const active = running();
    const { manager } = await data.open({
      mode: 'declarative',
      failed: [{ plugin: active, code: 'CRASHED' }],
      wrapStore: (inner) => ({ ...inner, read: () => store.read() }),
    });
    await expect(manager.status()).resolves.toMatchObject({
      restartRequired: true,
      plugins: [{ state: 'failed', failure: 'CRASHED' }],
    });
    await expect(reasonOf(manager.enable('sample'))).resolves.toBe('PLUGINS_DECLARATIVE');
  });
});

describe('updating', () => {
  it('ends the process of the version before once its calls have ended', async () => {
    const { manager, processes } = await serving();
    await expect(manager.selectVersion('sample', '1.1.0')).resolves.toMatchObject({
      plugins: [{ desiredVersion: '1.1.0', previousVersion: '1.0.0', active: running('1.1.0') }],
    });
    // A search that has begun may still come back to it.
    expect(processes.map(({ closed }) => closed)).toEqual([false, false]);
    await manager.disable('sample');
    await vi.waitFor(() => {
      expect(processes.map(({ closed }) => closed)).toEqual([true, true]);
    });
  });

  it('leaves the version before in service if the new one cannot be started', async () => {
    const { manager, calls, processes, logger } = await serving({ start: failing(['1.1.0']) });
    const status = await manager.selectVersion('sample', '1.1.0');
    expect(status).toMatchObject({
      restartRequired: false,
      plugins: [
        {
          state: 'version-pending',
          failure: 'IMPORT_FAILED',
          desiredVersion: '1.1.0',
          previousVersion: '1.0.0',
          active: { version: '1.0.0' },
        },
      ],
    });
    expect(logger.entries).toContainEqual(
      expect.objectContaining({ message: 'plugin could not be started' }),
    );
    expect((await calls.health(SAMPLE, never())).ok).toBe(true);
    // Nobody tries again unasked, and nothing goes back unasked.
    await expect(manager.status()).resolves.toEqual(status);
    await expect(manager.rollback('sample', '1.0.0')).resolves.toMatchObject({
      plugins: [{ state: 'active', failure: null, active: { version: '1.0.0' } }],
    });
    expect(processes).toHaveLength(1);
    expect(processes[0]?.closed).toBe(false);
  });

  it('takes the last of several choices, whatever is being started', async () => {
    const { start, next, waiting } = gate();
    const { manager, processes } = await serving({ start });
    await manager.install(v('1.2.0'));
    const first = manager.selectVersion('sample', '1.1.0');
    await next();
    const second = manager.selectVersion('sample', '1.2.0');
    (await next(1)).finish();
    // The first command does not wait for a start that nobody wants any more.
    await Promise.all([first, second]);
    expect(waiting.map(({ version }) => version)).toEqual(['1.1.0', '1.2.0']);
    await expect(manager.status()).resolves.toMatchObject({
      plugins: [{ state: 'active', active: { version: '1.2.0' } }],
    });
    expect(processes.map(({ plugin }) => plugin.version)).toEqual(['1.0.0', '1.2.0']);
  });

  it('ends a process that is ready too late', async () => {
    let finish = (): void => undefined;
    const { manager, processes } = await serving({
      // Does not listen to the signal.
      start: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const updating = manager.selectVersion('sample', '1.1.0');
    await vi.waitFor(async () => {
      expect(stateOf(await manager.status())).toBe('version-pending');
    });
    await manager.rollback('sample', '1.0.0');
    finish();
    await updating;
    await vi.waitFor(() => {
      expect(processes.map(({ closed }) => closed)).toEqual([false, true]);
    });
    expect(stateOf(await manager.status())).toBe('active');
  });

  it('is bound to the approved content, if there is an approval', async () => {
    const { manager } = await serving();
    const before = data.state();
    const { digests } = pluginPackage({ version: '1.1.0' });
    const select = (approval: unknown) =>
      manager.selectVersion('sample', '1.1.0', approval as { trusted: true });
    await expect(reasonOf(select({ trusted: false }))).resolves.toBe('NOT_APPROVED');
    const other = { ...digests, artifactSha256: '0'.repeat(64) };
    await expect(reasonOf(select({ trusted: true, expected: other }))).resolves.toBe(
      'DIGEST_MISMATCH',
    );
    expect(data.state()).toEqual(before);
    await expect(select({ trusted: true, expected: digests })).resolves.toMatchObject({
      plugins: [{ desiredVersion: '1.1.0' }],
    });
  });
});

describe('rolling back', () => {
  const updated = async (options: Options = {}) => {
    const opened = await serving(options);
    await opened.manager.selectVersion('sample', '1.1.0');
    return opened;
  };

  it('returns to the version that ran before, and forgets the one it leaves', async () => {
    const { manager, logger } = await updated();
    const status = await manager.rollback('sample', '1.0.0');
    expect(status).toMatchObject({
      restartRequired: false,
      plugins: [
        {
          state: 'active',
          desiredVersion: '1.0.0',
          previousVersion: null,
          active: { version: '1.0.0' },
          versions: [{ version: '1.0.0' }, { version: '1.1.0' }],
        },
      ],
    });
    const messages = () => logger.entries.filter(({ message }) => message === 'plugin rolled back');
    expect(messages()).toHaveLength(1);

    // A request that is sent twice does not go forward again.
    await expect(manager.rollback('sample', '1.0.0')).resolves.toEqual(status);
    expect(messages()).toHaveLength(1);
    await expect(reasonOf(manager.rollback('sample', '1.1.0'))).resolves.toBe(
      'ROLLBACK_UNAVAILABLE',
    );
    await expect(manager.removeVersion('sample', '1.1.0')).resolves.toMatchObject({
      plugins: [{ versions: [{ version: '1.0.0' }] }],
    });
  });

  it('needs the version to go back to', async () => {
    const { manager } = await serving();
    for (const version of ['1.1.0', '9.0.0', '../secret-value']) {
      const attempt = manager.rollback('sample', version);
      await expect(reasonOf(attempt)).resolves.toBe('ROLLBACK_UNAVAILABLE');
      await expect(attempt).rejects.not.toThrow('secret-value');
    }
    await expect(reasonOf(manager.rollback('other', '1.0.0'))).resolves.toBe('UNKNOWN_PLUGIN');
  });

  it('goes back to nothing but the version that is remembered', async () => {
    const { manager } = await updated();
    await manager.install(v('1.0.5'));
    const before = data.state();
    await expect(reasonOf(manager.rollback('sample', '1.0.5'))).resolves.toBe(
      'ROLLBACK_UNAVAILABLE',
    );
    expect(data.state()).toEqual(before);
  });

  it('changes nothing if that version is damaged or does not fit this server', async () => {
    const { manager } = await updated();
    const before = data.state();
    const directory = join(data.root, 'plugins/artifacts/sample/1.0.0');
    const [stored = ''] = readdirSync(directory);
    const file = join(directory, stored, 'plugin.mjs');
    rmSync(file);
    writeFileSync(file, 'something else');
    await expect(reasonOf(manager.rollback('sample', '1.0.0'))).resolves.toBe('ARTIFACT_INVALID');
    expect(data.state()).toEqual(before);
    expect(stateOf(await manager.status())).toBe('active');

    const { manager: upgraded } = await data.open({ sdkVersion: '0.9.0' });
    await expect(reasonOf(upgraded.rollback('sample', '1.0.0'))).resolves.toBe('SDK_INCOMPATIBLE');
    expect(data.state()).toEqual(before);
  });

  it('works after a start that failed', async () => {
    await updated();
    const { manager, calls } = await data.open({
      failed: [{ plugin: running('1.1.0'), code: 'IMPORT_FAILED' }],
      start: failing(['1.1.0']),
    });
    await expect(manager.status()).resolves.toMatchObject({
      plugins: [{ state: 'failed', failure: 'IMPORT_FAILED', active: null }],
    });
    await expect(manager.rollback('sample', '1.0.0')).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ enabled: true, state: 'active', active: { version: '1.0.0' } }],
    });
    expect((await calls.health(SAMPLE, never())).ok).toBe(true);
  });
});

describe('enabling', () => {
  it('stores the wish even if the plugin cannot be started, and tries again on request', async () => {
    let broken = true;
    const { manager, calls } = await data.open({
      start: () =>
        broken ? Promise.reject(new PluginLoadError('START_TIMEOUT', 'slow')) : Promise.resolve(),
    });
    await manager.install(v('1.0.0'));
    const failed = await manager.enable('sample');
    expect(failed).toMatchObject({
      restartRequired: false,
      plugins: [{ enabled: true, state: 'failed', failure: 'START_TIMEOUT', active: null }],
    });
    // It has never been in service, so no search misses it.
    expect(calls.providers()).toEqual([]);
    broken = false;
    await expect(manager.status()).resolves.toEqual(failed);
    await expect(manager.enable('sample')).resolves.toMatchObject({
      plugins: [{ state: 'active', failure: null }],
    });
  });

  it('gives an unexpected failure a reason, too', async () => {
    const { manager } = await data.open({ start: () => Promise.reject(new Error('secret')) });
    await manager.install(v('1.0.0'));
    await expect(manager.enable('sample')).resolves.toMatchObject({
      plugins: [{ state: 'failed', failure: 'PROCESS_FAILED' }],
    });
  });

  it('changes nothing if the plugin could not run anyway, but only looks if it is to run', async () => {
    const checked: string[] = [];
    const { manager } = await data.open({
      check: ({ version }) => {
        checked.push(version);
        return Promise.reject(new PluginManagementError('PREFLIGHT_FAILED', 'configuration'));
      },
    });
    await manager.install(v('1.0.0'));
    await manager.install(v('1.1.0'));
    await manager.selectVersion('sample', '1.1.0');
    expect(checked).toEqual([]);
    const before = data.state();
    await expect(reasonOf(manager.enable('sample'))).resolves.toBe('PREFLIGHT_FAILED');
    expect(checked).toEqual(['1.1.0']);
    expect(data.state()).toEqual(before);
    expect(stateOf(await manager.status())).toBe('disabled');
  });
});

describe('a process that ends for good', () => {
  it('takes its plugin out of service, visibly, until the operator acts', async () => {
    const { manager, calls, processes } = await serving();
    processes[0]?.giveUp('OUT_OF_MEMORY');
    await vi.waitFor(async () => {
      await expect(manager.status()).resolves.toMatchObject({
        plugins: [{ state: 'failed', failure: 'OUT_OF_MEMORY', active: null }],
      });
    });
    expect(processes[0]?.closed).toBe(true);
    // It has been in service, so searches still name it.
    expect(calls.providers()).toMatchObject([{ lifecycle: 'stopped' }]);
    await expect(manager.enable('sample')).resolves.toMatchObject({
      plugins: [{ state: 'active', failure: null }],
    });
    expect(calls.providers()).toMatchObject([{ lifecycle: 'ready' }]);
  });

  it('does not hide why another version could not be started', async () => {
    const { manager, processes } = await serving({ start: failing(['1.1.0'], 'START_TIMEOUT') });
    await manager.selectVersion('sample', '1.1.0');
    processes[0]?.giveUp('CRASHED');
    await vi.waitFor(async () => {
      await expect(manager.status()).resolves.toMatchObject({
        plugins: [{ state: 'failed', failure: 'START_TIMEOUT' }],
      });
    });
    await expect(manager.disable('sample')).resolves.toMatchObject({
      plugins: [{ state: 'disabled' }],
    });
  });

  it('is of no interest once the plugin has been replaced', async () => {
    const { manager, processes } = await serving();
    await manager.selectVersion('sample', '1.1.0');
    processes[0]?.giveUp('CRASHED');
    await Promise.resolve();
    expect(stateOf(await manager.status())).toBe('active');
  });

  it('shows that a process is being started again', async () => {
    const { manager, processes, runner } = await serving();
    Object.assign(processes[0] ?? {}, { up: false });
    await expect(manager.status()).resolves.toMatchObject({
      plugins: [{ state: 'activation-pending', active: { version: '1.0.0' } }],
    });
    expect(runner.processes()).toEqual([
      { id: 'sample', up: false, restarts: 0, residentBytes: null },
    ]);
  });
});

describe('leaving service', () => {
  it.each<[string, (manager: PluginManager) => Promise<PluginManagementStatus>]>([
    ['disabled', (manager) => manager.disable('sample')],
    ['removed', (manager) => manager.remove('sample')],
  ])('refuses calls once it is %s, and lets the running ones finish', async (name, retire) => {
    let finish = (): void => undefined;
    const health = () =>
      new Promise((resolve) => {
        finish = () => {
          resolve({ status: 'healthy', checkedAt: Date.now() });
        };
      });
    const { manager, calls, executor, logger, processes } = await serving({ behavior: { health } });
    const call = calls.health(SAMPLE, never());
    await vi.waitFor(() => {
      expect(executor.calls).toHaveLength(1);
    });

    // Does not wait for the call.
    const status = await retire(manager);
    expect([...status.plugins, ...status.removed]).toMatchObject([
      { state: 'draining', activeCalls: 1 },
    ]);
    expect(status.restartRequired).toBe(false);
    // New work does not know it any more.
    for (const refused of [
      await calls.health(SAMPLE, never()),
      await calls.resolve(SAMPLE, releaseRef('sample:1'), never()),
    ]) {
      expect(refused).toMatchObject({ ok: false, error: { code: 'UNKNOWN_PROVIDER' } });
    }
    expect(executor.calls).toHaveLength(1);
    expect(processes[0]?.closed).toBe(false);

    finish();
    expect((await call).ok).toBe(true);
    await vi.waitFor(() => {
      expect(logger.entries.at(-1)).toMatchObject({
        message: 'plugin stopped',
        fields: { pluginId: 'sample', version: '1.0.0' },
      });
    });
    expect(processes[0]?.closed).toBe(true);
    expect(stateOf(await manager.status())).toBe(name === 'removed' ? 'absent' : 'disabled');
  });

  it('does not keep it from being enabled again, and ends calls that take too long', async () => {
    const { manager, calls } = await serving({ behavior: { health: hang } });
    const call = calls.health(SAMPLE, never());
    await vi.waitFor(() => {
      expect(calls.providers()[0]?.active).toBe(1);
    });
    const real = globalThis.setTimeout;
    // The time is over when the test says so, however long the changes take to reach the disk.
    const graces: (() => void)[] = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((work: () => void, ms?: number) => {
      if (ms !== DRAIN_GRACE_MS) return real(work, ms);
      graces.push(work);
      return real(() => undefined, 0);
    });
    await manager.disable('sample');
    await expect(manager.enable('sample')).resolves.toMatchObject({
      plugins: [{ enabled: true, state: 'active', activeCalls: 1 }],
    });
    vi.restoreAllMocks();
    expect(calls.providers()).toMatchObject([{ lifecycle: 'ready', active: 0 }]);
    expect(graces).toHaveLength(1);
    graces[0]?.();
    await expect(call).resolves.toMatchObject({ error: { code: 'PROVIDER_STOPPED' } });
    await expect(manager.status()).resolves.toMatchObject({ plugins: [{ activeCalls: 0 }] });
  });

  it('leaves the other plugins alone', async () => {
    const { manager: setup } = await data.open();
    for (const id of ['other', 'sample']) {
      await setup.install(installRequest({ id }));
      await setup.enable(id);
    }
    const other = { id: 'other', version: '1.0.0', ...pluginPackage({ id: 'other' }).digests };
    const { manager, calls } = await data.open({ active: [other, running()] });
    await manager.disable('sample');
    await expect(manager.status()).resolves.toMatchObject({
      plugins: [
        { id: 'other', state: 'active' },
        { id: 'sample', state: 'disabled' },
      ],
    });
    expect((await calls.health(other, never())).ok).toBe(true);
  });

  it('ends every process when the server stops, also one that is being started', async () => {
    const { start, next } = gate();
    const { manager, processes } = await serving({ start });
    const updating = manager.selectVersion('sample', '1.1.0');
    await next();
    await manager.close();
    await updating;
    expect(processes.map(({ closed }) => closed)).toEqual([true]);
  });
});

describe('a change that fails', () => {
  const injected = (reason: 'DISK_FULL' | 'STORE_UNAVAILABLE') =>
    new PluginManagementError(reason, 'injected');
  const reporting =
    (before: boolean, reason: 'DISK_FULL' | 'STORE_UNAVAILABLE') =>
    (store: PluginStore): PluginStore => ({
      ...store,
      update: async (change) => {
        if (!before) await store.update(change);
        throw injected(reason);
      },
    });

  it.each(['DISK_FULL', 'STORE_UNAVAILABLE'] as const)(
    'leaves the plugin in service if it was not stored: %s',
    async (reason) => {
      const { manager, calls } = await serving({ wrapStore: reporting(true, reason) });
      await expect(reasonOf(manager.disable('sample'))).resolves.toBe(reason);
      expect(stateOf(await manager.status())).toBe('active');
      expect((await calls.health(SAMPLE, never())).ok).toBe(true);
    },
  );

  it('takes effect if it was stored in spite of the error', async () => {
    const { manager } = await serving({ wrapStore: reporting(false, 'STORE_UNAVAILABLE') });
    await expect(reasonOf(manager.disable('sample'))).resolves.toBe('STORE_UNAVAILABLE');
    expect(stateOf(await manager.status())).toBe('disabled');
  });

  /** The first change is stored, but reported as failed, and the first read after it is up to the test. */
  const uncertain = async (
    firstRead: (read: () => Promise<PluginState>) => Promise<PluginState>,
  ) => {
    let changes = 0;
    let reads = 0;
    const { manager, calls } = await serving({
      wrapStore: (store) => ({
        ...store,
        update: async (change) => {
          changes += 1;
          const first = changes === 1;
          const state = await store.update(change);
          if (first) throw injected('STORE_UNAVAILABLE');
          return state;
        },
        read: () => {
          reads += 1;
          return reads === 1 ? firstRead(() => store.read()) : store.read();
        },
      }),
    });
    return { manager, calls, serves: async () => (await calls.health(SAMPLE, never())).ok };
  };
  const unreadable = () => Promise.reject(injected('STORE_UNAVAILABLE'));

  it.each(['disable', 'remove'] as const)(
    'takes effect with the next status if nothing could be read: %s',
    async (command) => {
      const { manager, serves } = await uncertain(unreadable);
      await expect(reasonOf(manager[command]('sample'))).resolves.toBe('STORE_UNAVAILABLE');
      // Nobody knows yet whether it was stored.
      expect(await serves()).toBe(true);
      await manager.status();
      expect(await serves()).toBe(false);
    },
  );

  it('does not let an old state follow a newer one', async () => {
    let release = (): void => undefined;
    const enabled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { manager, serves } = await uncertain(async (read) => {
      const old = await read();
      await enabled;
      return old;
    });
    const disabling = reasonOf(manager.disable('sample'));
    expect(stateOf(await manager.enable('sample'))).toBe('active');
    release();
    await expect(disabling).resolves.toBe('STORE_UNAVAILABLE');
    expect(await serves()).toBe(true);
  });

  it('keeps its error if the state cannot be read either', async () => {
    const { manager, store, calls } = await serving();
    writeFileSync(data.lockfile, 'broken');
    await expect(reasonOf(manager.disable('sample'))).resolves.toBe('LOCKFILE_INVALID');
    expect((await calls.health(SAMPLE, never())).ok).toBe(true);
    await store.close();
  });
});

describe('concurrent commands', () => {
  it('are made one after the other, and none is lost', async () => {
    const { manager } = await serving();
    const outcomes = await Promise.allSettled([
      manager.install(v('1.2.0')),
      manager.selectVersion('sample', '1.2.0'),
      manager.install(installRequest({ id: 'other' })),
      manager.enable('other'),
      manager.rollback('sample', '1.0.0'),
      manager.removeVersion('sample', '1.1.0'),
      manager.rollback('sample', '1.2.0'),
    ]);
    expect(outcomes.map(({ status }) => status)).toEqual([
      ...Array.from({ length: 6 }, () => 'fulfilled'),
      'rejected',
    ]);
    await expect(manager.status()).resolves.toMatchObject({
      plugins: [
        { id: 'other', state: 'active' },
        {
          id: 'sample',
          state: 'active',
          desiredVersion: '1.0.0',
          versions: [{ version: '1.0.0' }, { version: '1.2.0' }],
        },
      ],
    });
  });

  it('agree with what serves, whatever their order', async () => {
    const { manager, calls } = await serving();
    await Promise.all([
      manager.disable('sample'),
      manager.enable('sample'),
      manager.disable('sample'),
      manager.enable('sample'),
    ]);
    await expect(manager.status()).resolves.toMatchObject({
      restartRequired: false,
      plugins: [{ enabled: true, state: 'active' }],
    });
    expect((await calls.health(SAMPLE, never())).ok).toBe(true);
  });
});
