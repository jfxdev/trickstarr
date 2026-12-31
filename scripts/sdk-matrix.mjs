// Builds a plugin once with the oldest SDK, then runs the same files through the loader of each released host and of
// the workspace, which needs `pnpm build` first.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildSync } from 'esbuild';
import { createWorld } from '../tests/support/external-acceptance.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Published 2026.12.29.4 and 2026.12.31, pinned so a new workspace SDK cannot replace either. When the workspace
// moves on to another SDK, add the last release with its present one.
const RELEASED = [
  ['0.3.0', '8f3bdaab316f0bde7612cff596af92f2782e7ceb'],
  ['0.4.0', '3194d9cba760cbf9c8addf1a85dc89e65d213b43'],
];
const SDK_RANGE = '>=0.3.0 <0.6.0';
const FORMER_RANGE = '>=0.3.0 <0.5.0';
const work = mkdtempSync(join(tmpdir(), 'trickstarr-sdk-matrix-'));
const consumer = join(work, 'consumer');
const dependencies = join(consumer, 'node_modules');
const file = (name) => join(consumer, name);
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: 'inherit' });
const execute = promisify(execFile);
const quietly = async (command, args, cwd) => {
  try {
    await execute(command, args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`${command} ${args.join(' ')} failed\n${error.stdout}${error.stderr}`, {
      cause: error,
    });
  }
};
const load = (checkout, entry) => import(pathToFileURL(join(checkout, entry)).href);
const typecheck = () =>
  run(
    process.execPath,
    [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', file('tsconfig.json')],
    consumer,
  );

async function host(version, revision) {
  const checkout = join(work, version);
  const archive = join(work, `${version}.tar`);
  mkdirSync(checkout);
  await quietly('git', ['archive', '--output', archive, revision], ROOT);
  await quietly('tar', ['-xf', archive, '-C', checkout], ROOT);
  await quietly('pnpm', ['install', '--frozen-lockfile'], checkout);
  await quietly('pnpm', ['exec', 'tsc', '-b', 'tsconfig.build.json'], checkout);
  return checkout;
}

function usePackages(checkout) {
  const scope = join(dependencies, '@trickstarr');
  rmSync(scope, { recursive: true, force: true });
  mkdirSync(scope);
  for (const name of ['sdk', 'provider-testing']) {
    symlinkSync(join(checkout, 'packages', name), join(scope, name), 'dir');
  }
}

function buildConsumer(oldest) {
  cpSync(join(ROOT, 'tests/external-consumer'), consumer, { recursive: true });
  mkdirSync(join(dependencies, '@types'), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules/@types/node'), join(dependencies, '@types/node'), 'dir');
  writeFileSync(file('package.json'), JSON.stringify({ private: true, type: 'module' }));
  writeFileSync(
    file('manifest.json'),
    JSON.stringify({ ...json(file('manifest.json')), sdk: SDK_RANGE }),
  );
  usePackages(oldest);
  typecheck();
  buildSync({
    absWorkingDir: consumer,
    entryPoints: ['plugin.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: 'plugin.mjs',
  });
  return {
    manifest: readFileSync(file('manifest.json')),
    artifact: readFileSync(file('plugin.mjs')),
  };
}

async function testHost(checkout, version, bundle) {
  const sdk = await load(checkout, 'packages/sdk/dist/index.js');
  const server = await load(checkout, 'apps/server/dist/index.js');
  const { createFixtureScraper } = await load(checkout, 'packages/provider-testing/dist/index.js');
  assert.equal(sdk.SDK_VERSION, version);
  assert.equal(json(join(checkout, 'packages/provider-testing/package.json')).version, version);

  usePackages(checkout);
  typecheck();
  run(process.execPath, ['check.mjs'], consumer);

  const directory = join(work, `plugins-${version}`);
  mkdirSync(directory);
  const world = createWorld({
    server,
    createFixtureScraper,
    directory,
    build: (changes) => ({
      ...bundle,
      manifest:
        Object.keys(changes).length === 0
          ? bundle.manifest
          : Buffer.from(JSON.stringify({ ...JSON.parse(bundle.manifest), ...changes })),
    }),
  });
  try {
    const pin = await world.install('external', {});
    const instance = await world.start([pin]);
    try {
      const [[first]] = await instance.pages(2);
      assert.ok(first);
      const outcome = await instance.resolve(first.release.id);
      assert.equal(outcome.ok && outcome.value.identity.status, 'verified');
      const health = await instance.application.calls.health(
        { id: 'external', version: '1.0.0' },
        new AbortController().signal,
      );
      assert.equal(health.ok && health.value.status, 'healthy');
    } finally {
      await instance.stop();
    }
    const rejected = async (name, changes, reason) => {
      const invalid = await world.install(`external-${name}`, changes);
      const start = async () => (await world.start([invalid])).stop();
      await assert.rejects(
        start(),
        (error) =>
          error.code === 'PROVIDERS_INVALID' &&
          error.issues.some((issue) => issue.includes(reason)),
      );
    };
    await rejected('version', { sdk: '^9.0.0' }, 'requires SDK');
    if (version === '0.5.0') await rejected('former', { sdk: FORMER_RANGE }, 'requires SDK');
    if (version === '0.3.0') {
      await rejected(
        'field',
        {
          browserScripts: [
            { pageHost: 'files.external.example', host: 'assets.example', path: '/app.js' },
          ],
        },
        'browserScripts',
      );
    }
    await rejected(
      'transport',
      { capabilities: { ...JSON.parse(bundle.manifest).capabilities, transports: ['future'] } },
      'transports',
    );
    assert.equal(hash(readFileSync(file('plugin.mjs'))), pin.artifactSha256);
    assert.equal(hash(readFileSync(file('manifest.json'))), pin.manifestSha256);
    console.log(`SDK ${version}: ${pin.manifestSha256} manifest, ${pin.artifactSha256} plugin`);
  } finally {
    world.dispose();
  }
}

try {
  const released = await Promise.all(
    RELEASED.map(async ([version, revision]) => [version, await host(version, revision)]),
  );
  const bundle = buildConsumer(released[0][1]);
  const { version: current } = json(join(ROOT, 'packages/sdk/package.json'));
  for (const [version, checkout] of [...released, [current, ROOT]])
    await testHost(checkout, version, bundle);
} finally {
  rmSync(work, { recursive: true, force: true });
}
