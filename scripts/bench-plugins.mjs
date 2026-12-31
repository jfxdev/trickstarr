/**
 * Measures what a process for each plugin costs: memory, the time to put one into service, and what the way to it and back
 * adds to a call. The plugin is synthetic and carries the SDK and Zod, like a real one. Needs Linux and a build.
 * Not a CI gate: timings depend on the machine. A build of another commit can be measured with
 *
 *   node scripts/bench-plugins.mjs [directory of the other build]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const here = resolve(fileURLToPath(new URL('..', import.meta.url)));
const root = resolve(process.argv[2] ?? here);
const { createApplication } = await import(
  pathToFileURL(join(root, 'apps/server/dist/index.js')).href
);
const work = mkdtempSync(join(tmpdir(), 'trickstarr-bench-'));
const { signal } = new AbortController();
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const manifestOf = (id) => ({
  manifestVersion: 1,
  id,
  version: '1.0.0',
  // The compared build may still be on SDK 0.3.0, and the synthetic plugin uses only basic fields.
  sdk: '>=0.3.0 <0.5.0',
  categories: ['movie'],
  capabilities: { transports: ['http'], pagination: { mode: 'none' }, searchFields: [] },
  allowedHosts: ['files.bench.example'],
  ratePolicy: { requestsPerSecond: 1, burst: 1, maxConcurrency: 1 },
  cachePolicy: { searchTtlSeconds: 300, emptyTtlSeconds: 30, healthTtlSeconds: 30 },
  configSchema: { type: 'object', additionalProperties: false },
  maintainers: [{ name: 'Benchmark' }],
});
const sourceOf = (id) => `
import { defineProvider, searchPageSchema } from '@trickstarr/sdk';
const release = (index) => ({
  ref: '${id}:' + index,
  category: 'movie',
  metadata: {
    name: 'Synthetic release ' + index,
    description: 'Invented for a benchmark. '.repeat(10),
    bio: null,
    releaseDate: null,
    attributes: { year: 2000, languages: ['pt-BR', 'en'], quality: '1080p' },
  },
  infoHash: null, sizeBytes: null, seeders: null,
});
export default defineProvider({
  manifest: ${JSON.stringify(manifestOf(id))},
  search: async ({ title }) => searchPageSchema.parse({
    items: Array.from({ length: title.startsWith('large') ? 100 : 1 }, (_, index) => release(index)),
  }),
  resolve: () => Promise.reject(new Error('not measured')),
  health: async () => ({ status: 'healthy', checkedAt: 0 }),
});`;

const directory = join(work, 'plugins');
async function install(id) {
  const { outputFiles } = await build({
    stdin: { contents: sourceOf(id), resolveDir: join(here, 'apps/server') },
    alias: { '@trickstarr/sdk': join(here, 'packages/sdk/dist/index.js') },
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  const artifact = outputFiles[0].contents;
  const manifest = JSON.stringify(manifestOf(id));
  mkdirSync(join(directory, id), { recursive: true });
  writeFileSync(join(directory, id, 'manifest.json'), manifest);
  writeFileSync(join(directory, id, 'plugin.mjs'), artifact);
  return { id, path: id, manifestSha256: sha256(manifest), artifactSha256: sha256(artifact) };
}

async function start(pins) {
  const file = join(work, 'trickstarr.yaml');
  const providers = Object.fromEntries(pins.map(({ id }) => [id, { enabled: true }]));
  writeFileSync(file, JSON.stringify({ version: 1, plugins: { allow: pins }, providers }));
  const started = performance.now();
  const application = await createApplication({
    env: {
      TRICKSTARR_PASSWORD: 'benchmark-only-password',
      TRICKSTARR_API_KEY: 'benchmark-only-key-'.repeat(3),
      TRICKSTARR_LOG_LEVEL: 'silent',
      TRICKSTARR_CONFIG_FILE: file,
      TRICKSTARR_PLUGIN_DIR: directory,
    },
  });
  return { application, ms: performance.now() - started };
}

const children = () =>
  readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        const status = readFileSync(`/proc/${pid}/status`, 'utf8');
        return (
          status.includes(`\nPPid:\t${process.pid}\n`) &&
          readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('child-main')
        );
      } catch {
        return false;
      }
    });
/** Proportional: what several processes share, such as the program of Node.js, counts once for all. */
const memoryOf = (pid) => {
  const text = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
  const read = (name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text)?.[1]) / 1024;
  return {
    pss: read('Pss'),
    rss: read('Rss'),
    own: read('Private_Dirty') + read('Private_Clean'),
  };
};
const sum = (values) => values.reduce((total, value) => total + value, 0);
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
  return { median: at(0.5), p95: at(0.95) };
};
const round = (value) => Math.round(value * 100) / 100;
const print = (name, values) =>
  console.log(
    `${name}: ${Object.entries(values)
      .map(([key, value]) => `${key} ${round(value)}`)
      .join(', ')}`,
  );

try {
  console.log(root === here ? 'this build' : `the build in ${process.argv[2]}`);
  const pins = [];
  for (let index = 0; index < 10; index += 1) pins.push(await install(`bench-${index}`));

  // The first start also compiles the server.
  await (await start([])).application.stop();
  for (const count of [0, 1, 5, 10]) {
    const times = [];
    let memory;
    for (let run = 0; run < 5; run += 1) {
      const { application, ms } = await start(pins.slice(0, count));
      times.push(ms);
      if (run === 4) {
        await sleep(1000);
        const own = children().map(memoryOf);
        memory = {
          'PSS of the server and plugins, MiB':
            memoryOf('self').pss + sum(own.map(({ pss }) => pss)),
          ...(own.length === 0
            ? {}
            : {
                'RSS of each, MiB': sum(own.map(({ rss }) => rss)) / own.length,
                'private to each, MiB': sum(own.map(({ own: value }) => value)) / own.length,
              }),
        };
      }
      await application.stop();
    }
    print(`${count} plugins, start of the application in ms`, summary(times));
    print(`${count} plugins, memory`, memory);
  }

  const { application } = await start(pins.slice(0, 5));
  const provider = { id: 'bench-0', version: '1.0.0' };
  const measure = async (runs, work_) => {
    for (let index = 0; index < 200; index += 1) await work_(`warm ${index}`, index);
    const times = [];
    for (let index = 0; index < runs; index += 1) {
      const started = performance.now();
      await work_(index);
      times.push(performance.now() - started);
    }
    return summary(times);
  };
  const query = (title) => ({ category: 'movie', title, pageSize: 100 });
  const call = async (title) => {
    const full = { year: null, season: null, episode: null, cursor: null, locale: 'pt-BR' };
    const answer = await application.calls.search(provider, { ...full, ...query(title) }, signal);
    if (!answer.ok) throw new Error(answer.error.code);
  };
  const search = async (title) => {
    const { partial, items } = await application.search.search({ query: query(title) }, { signal });
    if (partial || items.length === 0) throw new Error('unexpected result');
  };
  print('one call, 1 release, ms', await measure(1000, (n) => call(`small ${n}`)));
  print('one call, 100 releases, ms', await measure(1000, (n) => call(`large ${n}`)));
  print(
    'search with 5 plugins, 1 release each, ms',
    await measure(500, (n) => search(`small ${n}`)),
  );
  print(
    'search with 5 plugins, 100 releases each, ms',
    await measure(200, (n) => search(`large ${n}`)),
  );
  await application.stop();
} finally {
  rmSync(work, { recursive: true, force: true });
}
