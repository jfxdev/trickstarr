import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createApplication, type Application } from '@trickstarr/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CSRF } from '../../apps/server/tests/support/admin.js';
import { basic } from '../../apps/server/tests/support/api.js';
import { dataDirectory } from '../../apps/server/tests/support/plugin-store.js';
import { declarativeBundle } from '../support/declarative-plugin.js';
import { captureLogs, ENV } from '../support/env.js';
import { sha256 } from '../support/plugin-directory.js';

/** Path of a `forgejo` program. Optional, and never in CI so far: see docs/private-registries.md. */
const forgejo = process.env['TRICKSTARR_TEST_FORGEJO'] ?? '';
const run = promisify(execFile);

const HOST = 'git.lan.example';
const LAN = '192.168.1.20';
const ORG = 'private-org';
const PACKAGE = `@${ORG}/trickstarr-sample`;
/** For a throwaway server that listens on the loopback address only. */
const ADMIN = 'operator:throwaway-Pa55word';

/** Nothing of this process: no proxies, and no tokens. */
const clean = (home: string, more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PATH: process.env['PATH'],
  HOME: home,
  ...more,
});

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** A Forgejo with a private organization, one token that may publish and one that may only read. */
async function startForgejo() {
  const root = mkdtempSync(join(tmpdir(), 'trickstarr-forgejo-'));
  const at = (name: string) => join(root, name);
  const port = await freePort();
  await run('openssl', [
    ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
    ...[
      '-days',
      '2',
      '-subj',
      `/CN=${HOST}`,
      '-addext',
      `subjectAltName=DNS:${HOST},DNS:localhost`,
    ],
    ...['-keyout', at('key.pem'), '-out', at('cert.pem')],
  ]);
  const config = at('app.ini');
  const { stdout: user } = await run('id', ['-un']);
  writeFileSync(
    config,
    [
      `RUN_USER = ${user.trim()}`,
      // Forgejo refuses root. This one is reached by nobody else and is gone after the test.
      ...(process.getuid?.() === 0 ? ['I_AM_BEING_UNSAFE_RUNNING_AS_ROOT = true'] : []),
      `WORK_PATH = ${root}`,
      '[server]',
      ...['PROTOCOL = https', 'HTTP_ADDR = 127.0.0.1', `HTTP_PORT = ${String(port)}`],
      `ROOT_URL = https://${HOST}:${String(port)}/`,
      ...[`CERT_FILE = ${at('cert.pem')}`, `KEY_FILE = ${at('key.pem')}`],
      ...['OFFLINE_MODE = true', 'DISABLE_SSH = true'],
      ...['[database]', 'DB_TYPE = sqlite3', `PATH = ${at('forgejo.db')}`],
      ...['[security]', 'INSTALL_LOCK = true', '[log]', 'LEVEL = error', ''],
    ].join('\n'),
  );
  const cli = async (...args: string[]) => {
    const all = ['--work-path', root, '--config', config, ...args];
    return (await run(forgejo, all, { env: clean(root) })).stdout.trim();
  };
  const [name = '', password = ''] = ADMIN.split(':');
  await cli('migrate');
  await cli(
    ...['admin', 'user', 'create', '--admin', '--username', name, '--password', password],
    ...['--email', 'operator@example.org', '--must-change-password=false'],
  );
  const token = async (scope: string) => {
    const args = ['--username', name, '--token-name', scope, '--scopes', scope, '--raw'];
    const output = await cli('admin', 'user', 'generate-access-token', ...args);
    return output.split('\n').at(-1) ?? '';
  };
  const tokens = {
    write: await token('write:package'),
    read: await token('read:package'),
    unrelated: await token('read:issue'),
  };

  const server: ChildProcess = spawn(forgejo, ['--work-path', root, '--config', config, 'web'], {
    env: clean(root),
    stdio: 'ignore',
  });
  const ca = readFileSync(at('cert.pem'), 'utf8');
  const api = (method: string, path: string, body?: object) =>
    new Promise<number>((resolve, reject) => {
      const outgoing = request(
        {
          ...{ host: 'localhost', port, method, path, ca, auth: ADMIN },
          headers: { 'content-type': 'application/json' },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body === undefined ? undefined : JSON.stringify(body));
    });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await api('GET', '/api/healthz').catch(() => 0)) === 200) break;
    await delay(100);
  }
  const created = await api('POST', '/api/v1/orgs', { username: ORG, visibility: 'private' });
  if (created !== 201) throw new Error(`no organization: ${String(created)}`);

  const path = `/api/packages/${ORG}/npm/`;
  return {
    ca: at('cert.pem'),
    port,
    tokens,
    url: `https://${HOST}:${String(port)}${path}`,
    /** What the pipeline in docs/private-registries.md does, with npm itself. Returns what to pin. */
    async publish(version: string) {
      const project = at(`project-${version}`);
      mkdirSync(project);
      const { pin } = declarativeBundle(root, 'sample', version);
      await run('tar', ['-xzf', at(pin.source.path), '--strip-components=1', '-C', project]);
      writeFileSync(
        join(project, 'package.json'),
        JSON.stringify({ name: PACKAGE, version, files: ['manifest.json', 'plugin.mjs'] }),
      );
      const registry = `//localhost:${String(port)}${path}`;
      writeFileSync(
        join(project, '.npmrc'),
        `@${ORG}:registry=https:${registry}\n${registry}:_authToken=\${NPM_TOKEN}\n`,
      );
      const options = {
        cwd: project,
        env: clean(root, { NPM_TOKEN: tokens.write, NODE_EXTRA_CA_CERTS: at('cert.pem') }),
      };
      const { stdout } = await run('npm', ['pack', '--ignore-scripts', '--silent'], options);
      const file = join(project, stdout.trim());
      await run('npm', ['publish', file, '--ignore-scripts', '--fetch-retries=0'], options);
      return {
        ...pin,
        archiveDigest: sha256(readFileSync(file)),
        source: { type: 'npm' as const, registry: 'forge', package: PACKAGE, version },
      };
    },
    async stop() {
      const ended = once(server, 'exit');
      server.kill('SIGTERM');
      await ended;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe.skipIf(forgejo === '')('with a real Forgejo server', () => {
  let forge: Awaited<ReturnType<typeof startForgejo>>;
  let pins: Record<'1.0.0' | '2.0.0', Awaited<ReturnType<typeof forge.publish>>>;
  let data: ReturnType<typeof dataDirectory>;
  let logs: ReturnType<typeof captureLogs>;
  let application: Application | undefined;
  let seen: string[];
  let connections: string[];

  beforeAll(async () => {
    forge = await startForgejo();
    pins = { '1.0.0': await forge.publish('1.0.0'), '2.0.0': await forge.publish('2.0.0') };
    // Comes first in the list, and would not as text.
    await forge.publish('10.0.0');
  }, 60_000);
  afterAll(() => forge.stop());
  beforeEach(() => {
    data = dataDirectory();
    logs = captureLogs();
    seen = [];
    connections = [];
  });
  afterEach(async () => {
    await application?.stop();
    application = undefined;
    const files = data.files().map((path) => readFileSync(join(data.root, path), 'latin1'));
    for (const text of [...seen, logs.text(), ...files]) {
      for (const token of Object.values(forge.tokens)) expect(text).not.toContain(token);
    }
    data.remove();
  });

  async function start(plugins: object, token: string | null = forge.tokens.read) {
    await application?.stop();
    application = undefined;
    const config = join(data.base, 'trickstarr.yaml');
    const registry = {
      id: 'forge',
      url: forge.url,
      privateAddresses: [LAN],
      caFile: forge.ca,
      ...(token === null ? { authentication: 'none' } : {}),
    };
    writeFileSync(
      config,
      JSON.stringify({ version: 1, plugins: { registries: [registry], ...plugins } }),
    );
    application = await createApplication({
      env: {
        ...ENV,
        TRICKSTARR_LOG_LEVEL: 'debug',
        TRICKSTARR_CONFIG_FILE: config,
        TRICKSTARR_DATA_DIR: data.root,
        ...(token === null ? {} : { TRICKSTARR_REGISTRY_FORGE_TOKEN: token }),
      },
      // Only the name and the address are made up. The rest is what production does.
      network: {
        io: {
          lookup: (host) => Promise.resolve(host === HOST ? [LAN] : []),
          connect: (address, port) => {
            connections.push(`${address}:${String(port)}`);
            return connect({ host: '127.0.0.1', port });
          },
        },
      },
      logDestination: logs.destination,
    });
    return application;
  }
  async function post(path: string, payload?: object) {
    const response = await application?.app.inject({
      method: 'POST',
      url: `/admin/v1${path}`,
      headers: { ...basic(), ...CSRF },
      ...(payload === undefined ? {} : { payload }),
    });
    seen.push(response?.body ?? '');
    return { status: response?.statusCode, body: response?.json<unknown>() };
  }
  const running = ({ registry }: Application) =>
    registry.list().map(({ manifest }) => `${manifest.id}@${manifest.version}`);

  it('installs through the administrative API', async () => {
    const { source, archiveDigest } = pins['1.0.0'];
    await start({ mode: 'managed' });
    expect(await post('/plugin-previews', { source })).toMatchObject({
      status: 200,
      body: { integrity: { published: 'verified' }, approval: { archiveDigest } },
    });
    const approval = { trusted: true, archiveDigest };
    expect(await post('/plugin-installations', { source, approval })).toMatchObject({
      status: 200,
    });
    expect(await post('/plugins/sample/enable')).toMatchObject({ status: 200 });
    expect(new Set(connections)).toEqual(new Set([`${LAN}:${String(forge.port)}`]));

    connections.length = 0;
    expect(running(await start({ mode: 'managed' }))).toEqual(['sample@1.0.0']);
    expect(connections).toEqual([]);
  });

  it('lists the versions, and says which one is installed', async () => {
    const { source, archiveDigest } = pins['1.0.0'];
    const { version, ...named } = source;
    const list = (packageName: string) =>
      post('/plugin-versions', { source: { ...named, package: packageName } });
    const known = { prerelease: false, installable: true };
    await start({ mode: 'managed' });
    const approval = { trusted: true, archiveDigest };
    expect(await post('/plugin-installations', { source, approval })).toMatchObject({
      status: 200,
    });
    expect(await list(PACKAGE)).toEqual({
      status: 200,
      body: {
        registry: 'forge',
        package: PACKAGE,
        versions: [
          { ...known, version: '10.0.0', installed: false },
          { ...known, version: '2.0.0', installed: false },
          { ...known, version, installed: true },
        ],
        truncated: false,
      },
    });
    expect(await list(`@${ORG}/missing`)).toMatchObject({
      status: 404,
      body: { error: { code: 'PACKAGE_NOT_FOUND' } },
    });
    expect(new Set(connections)).toEqual(new Set([`${LAN}:${String(forge.port)}`]));
  });

  it('delivers, updates and rolls back what is declared', async () => {
    const declare = (version: keyof typeof pins) => ({
      mode: 'declarative',
      desired: [pins[version]],
    });
    expect(running(await start(declare('1.0.0')))).toEqual(['sample@1.0.0']);
    expect(running(await start(declare('2.0.0')))).toEqual(['sample@2.0.0']);
    connections.length = 0;
    expect(running(await start(declare('1.0.0')))).toEqual(['sample@1.0.0']);
    expect(connections).toEqual([]);
  });

  it.each<[string, () => string | null]>([
    ['nothing', () => null],
    ['a token without the scope', () => forge.tokens.unrelated],
    ['a token that does not exist', () => '0'.repeat(40)],
  ])('is refused with %s', async (_name, token) => {
    const { version, ...named } = pins['1.0.0'].source;
    expect(version).toBe('1.0.0');
    for (const [path, source] of [
      ['/plugin-previews', pins['1.0.0'].source],
      ['/plugin-versions', named],
    ] as const) {
      // A refusal is remembered, so each has a server of its own.
      await start({ mode: 'managed' }, token());
      expect(await post(path, { source })).toMatchObject({
        status: 502,
        body: { error: { code: 'SOURCE_REFUSED' } },
      });
    }
  });
});
