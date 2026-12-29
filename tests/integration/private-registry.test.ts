import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApplication, type Application } from '@trickstarr/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  describeForge,
  FORGE,
  FORGE_PATH,
  forgeSelection,
  listing,
  NPM,
  publishForge,
  SOURCE_HOSTS,
} from '../../apps/server/tests/support/acquisition.js';
import { CSRF } from '../../apps/server/tests/support/admin.js';
import { basic, KEY } from '../../apps/server/tests/support/api.js';
import {
  startFixtureNetwork,
  type FixtureNetwork,
} from '../../apps/server/tests/support/fixture-network.js';
import { dataDirectory } from '../../apps/server/tests/support/plugin-store.js';
import { signedIn, uiDirectory } from '../../apps/server/tests/support/ui.js';
import { declarativeBundle } from '../support/declarative-plugin.js';
import { API_KEY, captureLogs, ENV } from '../support/env.js';

const TOKEN = 'a3f1c07e5b9d2846a3f1c07e5b9d2846a3f1c07e';
const HOST = 'git.lan.example';
const LAN = '192.168.1.20';
const REGISTRY = { id: 'forge', url: `https://${FORGE}${FORGE_PATH}`, privateAddresses: [LAN] };

let network: FixtureNetwork;
let data: ReturnType<typeof dataDirectory>;
let ui: ReturnType<typeof uiDirectory>;
let logs: ReturnType<typeof captureLogs>;
let application: Application | undefined;
/** Everything that anybody could see. */
let seen: string[];

beforeAll(async () => {
  network = await startFixtureNetwork(SOURCE_HOSTS);
});
afterAll(() => network.close());
beforeEach(() => {
  data = dataDirectory();
  ui = uiDirectory();
  logs = captureLogs();
  seen = [];
  network.dns.set(HOST, [LAN]);
});
afterEach(async () => {
  await application?.stop();
  application = undefined;
  const files = data.files().map((path) => readFileSync(join(data.root, path), 'latin1'));
  for (const text of [...seen, logs.text(), ...files]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(Buffer.from(TOKEN).toString('base64').slice(0, 40));
  }
  network.reset();
  ui.remove();
  data.remove();
});

async function start(
  plugins: object,
  { token = TOKEN, safeMode = false }: { token?: string; safeMode?: boolean } = {},
): Promise<Application> {
  await application?.stop();
  application = undefined;
  const config = join(data.base, 'trickstarr.yaml');
  const secret = join(data.base, 'forge-token');
  writeFileSync(secret, `${token}\n`);
  writeFileSync(
    config,
    JSON.stringify({ version: 1, plugins: { registries: [REGISTRY], ...plugins } }),
  );
  application = await createApplication({
    env: {
      ...ENV,
      TRICKSTARR_LOG_LEVEL: 'debug',
      TRICKSTARR_CONFIG_FILE: config,
      TRICKSTARR_DATA_DIR: data.root,
      TRICKSTARR_SAFE_MODE: String(safeMode),
      TRICKSTARR_REGISTRY_FORGE_TOKEN_FILE: secret,
    },
    network: network.overrides,
    uiDirectory: ui.directory,
    logDestination: logs.destination,
  });
  seen.push(JSON.stringify(application.settings));
  return application;
}

async function ask(method: 'GET' | 'POST', path: string, payload?: object) {
  if (application === undefined) throw new Error('not started');
  const response = await application.app.inject({
    method,
    url: `/admin/v1${path}`,
    headers: { ...basic(), ...CSRF },
    ...(payload === undefined ? {} : { payload }),
  });
  seen.push(response.body, JSON.stringify(response.headers));
  return {
    status: response.statusCode,
    raw: response.rawPayload,
    body: () => response.json<never>(),
  };
}
const running = ({ registry }: Application) =>
  registry.list().map(({ manifest }) => `${manifest.id}@${manifest.version}`);

describe('a private registry in managed mode', () => {
  const managed = { mode: 'managed' };

  it('is previewed, approved, installed and runs after a restart without it', async () => {
    const { archive, pin } = declarativeBundle(data.base);
    publishForge(network, archive, TOKEN);
    await start(managed);
    const preview = await ask('POST', '/plugin-previews', { source: forgeSelection });
    expect(preview).toMatchObject({ status: 200 });
    expect(preview.body()).toMatchObject({
      source: { type: 'npm', registry: HOST, package: '@owner/plugin', version: '1.0.0' },
      integrity: { published: 'verified' },
      approval: { archiveDigest: pin.archiveDigest },
    });
    const approval = { trusted: true, archiveDigest: pin.archiveDigest };
    const installed = await ask('POST', '/plugin-installations', {
      source: forgeSelection,
      approval,
    });
    expect(installed.status).toBe(200);
    expect((await ask('POST', '/plugins/sample/enable')).status).toBe(200);

    network.received.length = 0;
    network.connections.length = 0;
    expect(running(await start(managed))).toEqual(['sample@1.0.0']);
    expect(network.connections).toEqual([]);
    expect((await ask('GET', '/plugins/sample')).status).toBe(200);
    expect((await ask('GET', '/diagnostics/sample')).status).toBe(200);
  });

  it('is offered to the operator by its name, and to nobody else', async () => {
    const { app } = await start(managed);
    const { read } = await signedIn(app);
    const { body } = await app.inject({ url: '/ui/api/status', headers: read });
    expect(JSON.parse(body)).toMatchObject({ pluginRegistries: [{ id: 'forge', host: HOST }] });
    seen.push(body);
    for (const url of ['/api/v1/providers', '/metrics', '/healthz', '/readyz']) {
      expect((await app.inject({ url, headers: KEY })).body).not.toContain(HOST);
    }
  });

  it('lists the versions of a package that an operator names, and nothing else of the registry', async () => {
    describeForge(network, TOKEN, {
      '0.1.9': {},
      '0.1.10': {},
      '0.2.0': { integrity: undefined },
      '0.3.0-rc.1': {},
      latest: {},
    });
    await start(managed);
    const { status, body } = await ask('POST', '/plugin-versions', { source: listing });
    expect(status).toBe(200);
    const known = { prerelease: false, installable: true, installed: false };
    expect(body()).toEqual({
      registry: 'forge',
      package: '@plugins/minimal',
      versions: [
        { ...known, version: '0.3.0-rc.1', prerelease: true },
        { ...known, version: '0.2.0', installable: false },
        { ...known, version: '0.1.10' },
        { ...known, version: '0.1.9' },
      ],
      truncated: false,
    });
    expect(network.received).toHaveLength(1);
  });

  it('shows which version is installed', async () => {
    const { archive, pin } = declarativeBundle(data.base);
    publishForge(network, archive, TOKEN);
    await start(managed);
    const { type, registry, package: name } = forgeSelection;
    const listed = async () =>
      (await ask('POST', '/plugin-versions', { source: { type, registry, package: name } })).body();
    expect(await listed()).toMatchObject({ versions: [{ version: '1.0.0', installed: false }] });
    const approval = { trusted: true, archiveDigest: pin.archiveDigest };
    const source = forgeSelection;
    expect((await ask('POST', '/plugin-installations', { source, approval })).status).toBe(200);
    expect(await listed()).toMatchObject({ versions: [{ version: '1.0.0', installed: true }] });
  });

  it.each<[string, () => void, number, string]>([
    [
      'refuses the token',
      () => {
        describeForge(network, 'another-token', ['1.0.0']);
      },
      502,
      'SOURCE_REFUSED',
    ],
    ['does not have the package', () => undefined, 404, 'PACKAGE_NOT_FOUND'],
    [
      'sends more than 2 MiB',
      () => {
        describeForge(network, TOKEN, ['1.0.0'], { readme: 'x'.repeat(2 * 1024 * 1024) });
      },
      413,
      'TOO_LARGE',
    ],
    [
      'describes another package',
      () => {
        describeForge(network, TOKEN, ['1.0.0'], { name: '@plugins/other' });
      },
      502,
      'SOURCE_INVALID',
    ],
  ])('lists nothing if it %s, and asks nobody else', async (_name, prepare, status, code) => {
    prepare();
    await start(managed);
    const answer = await ask('POST', '/plugin-versions', { source: listing });
    expect(answer.status).toBe(status);
    expect(answer.body()).toMatchObject({ error: { code } });
    expect(network.received.map(({ host }) => host)).toEqual([FORGE]);
    expect(network.paths(NPM)).toEqual([]);
    expect(logs.text()).toContain('administrative operation');
  });

  it('is not asked for a list that nobody may have, or that names it wrongly', async () => {
    describeForge(network, TOKEN, ['1.0.0']);
    const { app } = await start(managed);
    const send = async (headers: Record<string, string>, source: object) => {
      const { statusCode, body } = await app.inject({
        method: 'POST',
        url: '/admin/v1/plugin-versions',
        headers,
        payload: { source },
      });
      seen.push(body);
      const { error } = JSON.parse(body) as { error: { code: string } };
      return [statusCode, error.code];
    };
    const operator = { ...basic(), ...CSRF };
    expect(await send(basic(), listing)).toEqual([403, 'FORBIDDEN']);
    for (const headers of [CSRF, { ...KEY, ...CSRF }, { ...basic(API_KEY), ...CSRF }]) {
      expect((await send(headers, listing))[0]).toBe(401);
    }
    expect(await send(operator, { ...listing, registry: 'other' })).toEqual([
      400,
      'SELECTION_INVALID',
    ]);
    const { registry, ...unnamed } = listing;
    expect(registry).toBe('forge');
    for (const source of [
      unnamed,
      { ...listing, version: '1.0.0' },
      { ...listing, url: 'https://evil.example/' },
      { ...listing, type: 'github' },
    ]) {
      expect((await send(operator, source))[0]).toBe(400);
    }
    expect(network.connections).toEqual([]);
  });

  it('cannot be added or changed by a request', async () => {
    await start(managed);
    for (const more of [
      { registry: HOST },
      { registry: 'other' },
      { registry: 'forge', url: 'https://evil.example/' },
      { registry: 'forge', token: 'x' },
    ]) {
      const { status } = await ask('POST', '/plugin-previews', {
        source: { ...forgeSelection, ...more },
      });
      expect(status).toBe(400);
    }
    expect(network.connections).toEqual([]);
  });

  it('shows no more than a code when it refuses the token', async () => {
    publishForge(network, declarativeBundle(data.base).archive, 'another-token');
    await start(managed);
    const { status, body } = await ask('POST', '/plugin-previews', { source: forgeSelection });
    expect(status).toBe(502);
    expect(body()).toMatchObject({ error: { code: 'SOURCE_REFUSED' } });
    expect(logs.text()).toContain('SOURCE_REFUSED');
  });

  it('leaves no trace of the token in a backup, which can be restored without the registry', async () => {
    const { archive, pin } = declarativeBundle(data.base);
    publishForge(network, archive, TOKEN);
    await start(managed);
    const { acquisition, plugins } = application ?? {};
    await acquisition?.install(forgeSelection, { trusted: true, archive: pin.archiveDigest });
    await plugins?.enable('sample');
    await start(managed, { safeMode: true });
    const backup = await ask('GET', '/plugins/maintenance/backup');
    expect(backup.status).toBe(200);
    expect(backup.raw.toString('latin1')).toContain(HOST);
    expect(backup.raw.toString('latin1')).not.toContain(TOKEN);
    await plugins?.close();

    await application?.stop();
    data.remove();
    data = dataDirectory();
    network.reset();
    const { app } = await start(managed, { safeMode: true });
    const restored = await app.inject({
      method: 'POST',
      url: '/admin/v1/plugins/maintenance/restore?trusted=true',
      headers: { ...basic(), ...CSRF, 'content-type': 'application/octet-stream' },
      payload: backup.raw,
    });
    expect(restored.statusCode).toBe(204);
    expect(running(await start({ ...managed, registries: [] }))).toEqual(['sample@1.0.0']);
    expect(network.connections).toEqual([]);
  });

  it('does not let a plugin use the opened address, whatever hosts it declares', async () => {
    const { archive, pin } = declarativeBundle(data.base, 'sample', '1.0.0', {
      allowedHosts: [HOST],
      onSearch: `await context.scraper.fetch({ host: '${HOST}', path: '/' });`,
    });
    publishForge(network, archive, TOKEN);
    const { acquisition, plugins } = await start(managed);
    await acquisition?.install(forgeSelection, { trusted: true, archive: pin.archiveDigest });
    await plugins?.enable('sample');
    network.connections.length = 0;
    const { app } = await start(managed);
    const search = await app.inject({
      method: 'POST',
      url: '/api/v1/search',
      headers: KEY,
      payload: { query: { category: 'movie', title: 'x' } },
    });
    expect(search.json()).toMatchObject({
      partial: true,
      providers: [
        { provider: { id: 'sample' }, status: 'failed', error: { code: 'ACCESS_DENIED' } },
      ],
    });
    expect(network.connections).toEqual([]);
    expect(logs.text()).toContain('request denied by network policy');
  });
});

describe('a private registry in declarative mode', () => {
  const declare = (pin: object, version = '1.0.0') => ({
    mode: 'declarative',
    desired: [{ ...pin, source: { ...forgeSelection, version } }],
  });

  it('delivers what is pinned, once', async () => {
    const { archive, pin } = declarativeBundle(data.base);
    publishForge(network, archive, TOKEN);
    expect(running(await start(declare(pin)))).toEqual(['sample@1.0.0']);
    expect(network.received).toHaveLength(2);
    const committed = readFileSync(data.lockfile, 'utf8');
    expect(committed).toContain(HOST);

    network.received.length = 0;
    // With other credentials, too: nobody is asked.
    expect(running(await start(declare(pin), { token: 'expired-token' }))).toEqual([
      'sample@1.0.0',
    ]);
    expect(network.received).toEqual([]);
    expect(readFileSync(data.lockfile, 'utf8')).toBe(committed);
  });

  it.each<[string, (archive: Buffer) => void, string]>([
    [
      'refuses the token',
      (archive) => {
        publishForge(network, archive, 'another-token');
      },
      'SOURCE_REFUSED',
    ],
    [
      'has something else',
      () => {
        publishForge(
          network,
          declarativeBundle(data.base, 'sample', '2.0.0', { name: 'replaced' }).archive,
          TOKEN,
        );
      },
      'DIGEST_MISMATCH',
    ],
    [
      'moved to an address that is not opened',
      (archive) => {
        publishForge(network, archive, TOKEN);
        network.dns.set(HOST, ['192.168.1.99']);
      },
      'DESTINATION_REFUSED',
    ],
  ])('keeps the last good set if it %s, and can roll back', async (_name, publish, reason) => {
    const first = declarativeBundle(data.base);
    publishForge(network, first.archive, TOKEN);
    await start(declare(first.pin));
    const committed = readFileSync(data.lockfile, 'utf8');

    const second = declarativeBundle(data.base, 'sample', '2.0.0');
    publish(second.archive);
    expect(running(await start(declare(second.pin)))).toEqual(['sample@1.0.0']);
    expect((await ask('GET', '/plugins')).body()).toMatchObject({ reconciliationError: reason });
    expect(readFileSync(data.lockfile, 'utf8')).toBe(committed);

    network.dns.set(HOST, [LAN]);
    publishForge(network, second.archive, TOKEN);
    expect(running(await start(declare(second.pin)))).toEqual(['sample@2.0.0']);
    network.received.length = 0;
    expect(running(await start(declare(first.pin)))).toEqual(['sample@1.0.0']);
    expect(network.received).toEqual([]);
  });

  it('is not asked in safe mode', async () => {
    const { archive, pin } = declarativeBundle(data.base);
    publishForge(network, archive, TOKEN);
    expect(running(await start(declare(pin), { safeMode: true }))).toEqual([]);
    expect(network.connections).toEqual([]);
  });
});
