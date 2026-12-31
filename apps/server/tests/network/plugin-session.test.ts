import { createFakeLogger } from '@trickstarr/provider-testing';
import type { InteractiveRequest, Provider, ProviderContext } from '@trickstarr/sdk';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  supervisePlugin,
  type SupervisedPlugin,
} from '../../src/infrastructure/plugin-process/plugin-process.js';
import {
  OTHER,
  reply,
  SITE,
  startFixtureNetwork,
  type FixtureNetwork,
} from '../support/fixture-network.js';
import { startRuntime } from '../support/runtime.js';

// A plugin in a process of its own that asks the server for sessions of the real browser (ADR 034, ADR 035).

const CODE = `export default {
  manifest: {},
  async search({ steps, path = '/', result }, context) {
    try {
      const page = await context.scraper.interact({ host: '${SITE}', path, steps, ...(result && { result }) });
      return { page };
    } catch (error) {
      return { code: error.code, retry: error.retry, aborted: context.signal.aborted };
    }
  },
  async resolve() {},
  async health({ scraper }) { return { pid: process.pid, scraper: Object.keys(scraper) }; },
};`;

const browserSession = {
  allowedHosts: [SITE],
  capabilities: {
    transports: ['browser-session' as const],
    pagination: { mode: 'none' as const },
    searchFields: [],
  },
};
let network: FixtureNetwork;
let under: ReturnType<typeof startRuntime>;
let plugin: SupervisedPlugin;
let provider: Record<'search' | 'health', (...args: unknown[]) => Promise<unknown>>;

beforeAll(async () => {
  network = await startFixtureNetwork();
});
beforeEach(async () => {
  under = startRuntime(network);
  const artifact = Buffer.from(CODE);
  plugin = supervisePlugin({
    id: 'session',
    artifact,
    reload: () => Promise.resolve(artifact),
    logger: createFakeLogger(),
  });
  provider = (await plugin.load()) as typeof provider;
  network.routes.set(`${SITE}/`, reply(200, '<a id="next" href="/next">Next</a>'));
  network.routes.set(`${SITE}/next`, reply(200, '<p>arrived</p>'));
});
afterEach(async () => {
  await plugin.close();
  await under.runtime.close(0);
  network.reset();
});
afterAll(() => network.close());

function contextOf(signal = new AbortController().signal, declared: object = browserSession) {
  return {
    ...{ config: {}, signal, deadline: Date.now() + 15_000, logger: createFakeLogger() },
    clock: { now: () => Date.now() },
    scraper: under.scraper('session', declared, signal, 15_000),
  } as unknown as ProviderContext;
}
const steps = (host = SITE): InteractiveRequest['steps'] => [
  { click: '#next', destination: { host, pathPrefix: '/next' } },
];
const active = () => under.runtime.status('session').active;

it('gets the document at the end of its steps', async () => {
  await expect(provider.health(contextOf())).resolves.toMatchObject({
    scraper: ['fetch', 'render', 'interact'],
  });
  await expect(provider.search({ steps: steps() }, contextOf())).resolves.toEqual({
    page: { status: 200, html: expect.stringContaining('arrived') as string },
  });
  expect(network.paths(SITE)).toEqual(['/', '/next']);
  expect(active()).toBe(0);
});

it('gets data at the end of a session that goes through nested JSON', async () => {
  const json = { 'content-type': 'application/json' };
  const next = `https://${SITE}/result?signature=${'a'.repeat(2000)}`;
  network.routes.set(`${SITE}/config`, reply(200, JSON.stringify({ data: [{ next }] }), json));
  network.routes.set(`${SITE}/result`, reply(200, '{"links":["one"]}', json));
  const visit = (fromJson: unknown) =>
    provider.search(
      {
        steps: [
          { navigate: { host: SITE, path: '/config' }, destination: { host: SITE } },
          { navigate: { fromJson }, destination: { host: SITE, pathPrefix: '/result' } },
        ],
        result: { type: 'json' },
      },
      contextOf(),
    );
  await expect(visit({ path: ['data', 0, 'next'] })).resolves.toEqual({
    page: { status: 200, html: '', content: { type: 'json', value: { links: ['one'] } } },
  });
  network.received.length = 0;
  await expect(visit({ path: ['data', '__proto__'] })).resolves.toMatchObject({
    code: 'ACCESS_DENIED',
  });
  expect(network.received).toEqual([]);
});

it.each([
  ['a transport that it has not declared', steps(), {}, 'UNSUPPORTED_CAPABILITY'],
  ['a host that it has not declared', steps(OTHER), browserSession, 'ACCESS_DENIED'],
  ['a step that is no step', [{ evaluate: 'alert(1)' }], browserSession, 'ACCESS_DENIED'],
  ['too many steps', Array(9).fill(steps()[0]), browserSession, 'ACCESS_DENIED'],
  ['no steps at all', undefined, browserSession, 'ACCESS_DENIED'],
])('is refused %s, by the server and before any request', async (_name, asked, declared, code) => {
  await expect(
    provider.search({ steps: asked }, contextOf(undefined, declared)),
  ).resolves.toMatchObject({ code });
  expect(network.received).toEqual([]);
});

it('hears of a refusal of the source, which then cools down for it', async () => {
  network.routes.set(`${SITE}/next`, reply(429, '<p>refused</p>', { 'retry-after': '120' }));
  await expect(provider.search({ steps: steps() }, contextOf())).resolves.toMatchObject({
    code: 'RATE_LIMITED',
    retry: { retryAfterMs: expect.any(Number) as number },
  });
  expect(under.runtime.status('session').health).toBe('rate-limited');
  const before = network.received.length;
  await expect(provider.search({ steps: steps() }, contextOf())).resolves.toMatchObject({
    code: 'RATE_LIMITED',
  });
  expect(network.received).toHaveLength(before);
  expect(active()).toBe(0);
});

it('loses its session when its call is cancelled, and goes on serving', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<button id="next" disabled>Wait</button>'));
  const { pid } = (await provider.health(contextOf())) as { pid: number };
  const gate = new AbortController();
  const pending = provider.search({ steps: steps() }, contextOf(gate.signal));
  await expect.poll(() => network.paths(SITE)).toContain('/');
  expect(active()).toBe(1);
  gate.abort();
  await expect(pending).resolves.toMatchObject({ code: 'CANCELLED', aborted: true });
  await expect.poll(active).toBe(0);
  expect(network.paths(SITE)).toEqual(['/']);
  await expect(provider.health(contextOf())).resolves.toMatchObject({ pid });
});

it('ends with the process of the plugin', async () => {
  network.routes.set(`${SITE}/`, reply(200, '<button id="next" disabled>Wait</button>'));
  const gate = new AbortController();
  const pending = (provider as unknown as Provider).search(
    { steps: steps() } as never,
    contextOf(gate.signal),
  );
  const refused = expect(pending).rejects.toThrow();
  await expect.poll(() => network.paths(SITE)).toContain('/');
  await plugin.close();
  await refused;
  // The executor ends the signal of a call that has failed.
  gate.abort();
  await expect.poll(active).toBe(0);
  expect(network.paths(SITE)).toEqual(['/']);
});
