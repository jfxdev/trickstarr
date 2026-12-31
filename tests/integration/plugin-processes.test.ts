import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeLogger } from '@trickstarr/provider-testing';
import type { ProviderContext } from '@trickstarr/sdk';
import { build } from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROCESS_LIMITS,
  type ProcessLimits,
} from '../../apps/server/src/infrastructure/plugin-process/limits.js';
import {
  supervisePlugin,
  type SupervisedPlugin,
} from '../../apps/server/src/infrastructure/plugin-process/plugin-process.js';

// Real processes with synthetic plugins. Limits are shorter than those of the server, so that the tests are, too.

type Loaded = Record<'search' | 'resolve' | 'health', (...args: unknown[]) => Promise<unknown>>;

const linux = process.platform === 'linux';
const running: SupervisedPlugin[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((plugin) => plugin.close()));
});

const moduleOf = ({ top = '', search = '', health = 'return process.pid;' }): Buffer =>
  Buffer.from(`${top}
export default {
  manifest: { id: 'sample' },
  async search(query, context) { ${search} },
  async resolve() {},
  async health(context) { ${health} },
};`);

function context(overrides: object = {}): ProviderContext {
  return {
    config: {},
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    clock: { now: () => Date.now() },
    logger: createFakeLogger(),
    scraper: { fetch: () => Promise.resolve('page'), render: vi.fn() },
    ...overrides,
  } as unknown as ProviderContext;
}

async function run(
  code: Parameters<typeof moduleOf>[0],
  limits: Partial<ProcessLimits> = {},
): Promise<{ plugin: SupervisedPlugin; provider: Loaded }> {
  const artifact = moduleOf(code);
  const plugin = supervisePlugin({
    id: 'sample',
    artifact,
    reload: () => Promise.resolve(artifact),
    logger: createFakeLogger(),
    limits: { ...PROCESS_LIMITS, checkMs: 100, restartDelaysMs: [10], ...limits },
  });
  running.push(plugin);
  return { plugin, provider: (await plugin.load()) as Loaded };
}
const outcome = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );
const exists = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const gone = async (pid: number) => {
  await vi.waitFor(
    () => {
      expect(exists(pid)).toBe(false);
    },
    { timeout: 5000 },
  );
};

describe('a failure in one plugin', () => {
  it.each<[string, string, Partial<ProcessLimits>]>([
    ['exits', 'process.exit(0);', {}],
    [
      'leaves a rejection behind',
      'Promise.reject(new Error("x")); await new Promise(() => {});',
      {},
    ],
    [
      'throws in a timer',
      'setTimeout(() => { throw new Error("x"); }); await new Promise(() => {});',
      {},
    ],
    ['never returns to the event loop', 'for (;;);', {}],
    [
      'fills the heap',
      'const all = []; for (;;) all.push(new Array(1e5).fill({}));',
      // The memory is what should end it.
      { heapMegabytes: 32, missedChecks: 100 },
    ],
    ...(linux
      ? ([
          [
            'fills the memory with buffers',
            `const all = [];
            for (;;) { all.push(Buffer.alloc(8e6, 1)); await new Promise((next) => setTimeout(next, 5)); }`,
            { residentBytes: 128 * 1024 * 1024 },
          ],
        ] satisfies [string, string, Partial<ProcessLimits>][])
      : []),
    [
      'floods the server',
      'for (;;) { for (let i = 0; i < 500; i += 1) context.logger.info("x"); await null; await new Promise(setImmediate); }',
      { messageBurst: 1000, messagesPerSecond: 100 },
    ],
  ])('that %s leaves the others alone, and it comes back', async (_name, search, limits) => {
    const bad = await run({ search }, limits);
    const good = await run({});
    const first = await bad.provider.health(context());
    const pid = await good.provider.health(context());
    const failed = outcome(bad.provider.search({}, context()));
    let answers = 0;
    let done = false as boolean;
    void failed.then(() => (done = true));
    while (!done) {
      expect(await good.provider.health(context())).toBe(pid);
      answers += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await failed).toBeInstanceOf(Error);
    expect(answers).toBeGreaterThan(0);
    await gone(first as number);
    await vi.waitFor(
      () => {
        expect(bad.plugin.status()).toMatchObject({ up: true, restarts: 1 });
      },
      { timeout: 5000 },
    );
    expect(await bad.provider.health(context())).not.toBe(first);
    expect(good.plugin.status()).toMatchObject({ up: true, restarts: 0 });
  });

  it('that comes back each time ends in giving up', async () => {
    const { plugin, provider } = await run({ search: 'process.exit(1);' });
    await outcome(provider.search({}, context()));
    await vi.waitFor(() => {
      expect(plugin.status()).toMatchObject({ up: true, restarts: 1 });
    });
    await outcome(provider.search({}, context()));
    await expect(plugin.failed).resolves.toBe('CRASHED');
    await expect(provider.health(context())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it.each([
    ['never finishes loading', 'await new Promise(() => setInterval(() => {}, 1000));'],
    ['loops while it is loaded', 'for (;;);'],
  ])('that %s ends after a while', async (_name, top) => {
    await expect(run({ top }, { startMs: 700 })).rejects.toMatchObject({ code: 'START_TIMEOUT' });
  });
});

describe('the process of a plugin', () => {
  it('gets no variable, file or argument that belongs to the server', async () => {
    vi.stubEnv('TRICKSTARR_API_KEY', 'secret-of-the-server');
    vi.stubEnv('TRICKSTARR_GARDARR_TOKEN', 'token-of-gardarr');
    // Node.js opens files so that they are not passed on. This is what a library could leave behind.
    const descriptor = openSync(fileURLToPath(import.meta.url), 'r');
    try {
      const { provider } = await run({
        health: `const { readdirSync, readlinkSync } = await import('node:fs');
          const files = ${String(linux)} ? readdirSync('/proc/self/fd').flatMap((fd) => {
            try { return [readlinkSync('/proc/self/fd/' + fd)]; } catch { return []; }
          }) : [];
          return { env: Object.keys(process.env), args: process.argv.slice(2), cwd: process.cwd(), files };`,
      });
      const seen = (await provider.health(context())) as Record<string, string[]>;
      // macOS adds a variable of its own to every process.
      expect(seen['env']?.filter((name) => !/^(__CF|TZ$)/.test(name))).toEqual([]);
      expect(seen).toMatchObject({ args: [], cwd: '/' });
      const files = seen['files'] ?? [];
      expect(files.filter((path) => path.startsWith('socket:'))).toHaveLength(linux ? 1 : 0);
      expect(files.filter((path) => path.startsWith('/') && !path.startsWith('/dev/'))).toEqual(
        files.filter((path) => path.startsWith('/proc/')),
      );
    } finally {
      closeSync(descriptor);
      vi.unstubAllEnvs();
    }
  });

  it('hears that its call was given up, and can use what the call lends it', async () => {
    const { provider } = await run({
      search: `if (query.fetch) return context.scraper.fetch({});
        return new Promise((resolve) => context.signal.addEventListener('abort', () => resolve(context.signal.reason.name)));`,
    });
    await expect(provider.search({ fetch: true }, context())).resolves.toBe('page');
    const signal = AbortSignal.timeout(30);
    await expect(provider.search({}, context({ signal }))).resolves.toBe('TimeoutError');
  });

  it('ends with the plugin, and so does what it has started', async () => {
    const { plugin, provider } = await run({
      health: `const { spawn } = await import('node:child_process');
        return [process.pid, spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid];`,
    });
    const pids = (await provider.health(context())) as number[];
    expect(pids.map(exists)).toEqual([true, true]);
    await plugin.close();
    for (const pid of pids) await gone(pid);
  });

  it.runIf(linux).each(['SIGKILL', 'SIGTERM'] as const)(
    'ends with a server that ends by %s, even in an endless loop',
    async (signal) => {
      const directory = mkdtempSync(join(tmpdir(), 'trickstarr-parent-'));
      try {
        const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
        await build({
          entryPoints: {
            parent: source('../support/plugin-parent.ts'),
            'child-main': source(
              '../../apps/server/src/infrastructure/plugin-process/child-main.ts',
            ),
          },
          alias: { '@trickstarr/sdk': source('../../packages/sdk/src/index.ts') },
          bundle: true,
          platform: 'node',
          format: 'esm',
          outdir: directory,
        });
        writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
        writeFileSync(join(directory, 'plugin.mjs'), moduleOf({ search: 'for (;;);' }));
        const parent = spawn(
          process.execPath,
          [join(directory, 'parent.js'), join(directory, 'plugin.mjs')],
          { stdio: ['ignore', 'pipe', 'inherit'] },
        );
        const [line] = (await once(parent.stdout, 'data')) as [Buffer];
        const pid = Number(line.toString());
        expect(exists(pid)).toBe(true);
        parent.kill(signal);
        await once(parent, 'exit');
        await gone(pid);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
