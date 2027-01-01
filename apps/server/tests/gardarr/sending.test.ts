import { createFakeClock, createFakeLogger } from '@trickstarr/provider-testing';
import { artifactSchema, type ArtifactInput } from '@trickstarr/sdk';
import type { ResolutionOutcome } from '@trickstarr/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createGardarrSending,
  SETTLE_MS,
  type SendRequest,
} from '../../src/application/gardarr/sending.js';
import { createGardarrClient } from '../../src/infrastructure/gardarr/client.js';
import { BearerToken } from '../../src/infrastructure/secrets.js';
import { startFixtureNetwork, type FixtureNetwork } from '../support/fixture-network.js';
import {
  GARDARR,
  GARDARR_LAN,
  GARDARR_TOKEN,
  hash,
  installGardarr,
  magnetOf,
  MOVIES,
  NODE,
  nodeId,
  OTHER_NODE,
  type FakeGardarr,
} from '../support/gardarr.js';
import { fakeMagnet, fakeTorrent } from '../support/resolution.js';
import { NOT_SENDABLE, WANTED } from './refused.js';

let network: FixtureNetwork;
let gardarr: FakeGardarr;
beforeAll(async () => {
  network = await startFixtureNetwork([GARDARR]);
});
afterAll(() => network.close());
beforeEach(() => {
  gardarr = installGardarr(network);
});
afterEach(() => {
  network.reset();
});

const deliver = (artifact: ArtifactInput): ResolutionOutcome =>
  ({ ok: true, value: { artifact: artifactSchema.parse(artifact) } }) as never;
const magnet = (uri = magnetOf(WANTED)) => deliver(fakeMagnet({ uri }));

/** The real client and the fake Gardarr. Only the source is a function. */
function service(
  resolve: (
    id: string,
    signal: AbortSignal,
  ) => ResolutionOutcome | Promise<ResolutionOutcome> = () => magnet(),
) {
  const clock = createFakeClock();
  const logger = createFakeLogger();
  const resolved: string[] = [];
  const client = createGardarrClient({
    access: {
      ...{ host: GARDARR, port: 443, privateAddresses: [GARDARR_LAN] },
      token: new BearerToken(GARDARR_TOKEN),
    },
    clock,
    logger,
    ...network.overrides,
    timeouts: { readMs: 2000, addMs: 300 },
  });
  const sending = createGardarrSending({
    gardarr: client,
    resolution: {
      resolve: async (id, { signal }) => {
        resolved.push(id);
        return resolve(id, signal);
      },
    },
    clock,
    logger,
    confirmAfterMs: [0, 1, 1],
  });
  return { sending, clock, logger, resolved };
}

const request = (overrides: Partial<SendRequest> = {}): SendRequest => ({
  releaseId: 'release',
  infoHash: WANTED,
  nodeId: NODE.id,
  categoryId: MOVIES,
  tags: ['trickstarr'],
  directory: null,
  allowSecondCopy: false,
  ...overrides,
});
const sent = { status: 'sent', missingTags: [], otherCategory: false };
const failing = (reason: string) => expect.objectContaining({ reason }) as Error;

describe('sending a release to Gardarr', () => {
  it('asks the source again and sends what the server has checked', async () => {
    const { sending, resolved, logger } = service();
    await expect(sending.send(request())).resolves.toEqual({ ok: true, outcome: sent });
    expect(resolved).toEqual(['release']);
    expect(gardarr.added()).toEqual([
      { magnet_uri: magnetOf(WANTED), category: 'Movies', tags: ['trickstarr'] },
    ]);
    expect(gardarr.has(NODE.id, WANTED)).toBeDefined();
    const lines = JSON.stringify(logger.entries);
    for (const secret of [WANTED, 'magnet:', GARDARR_TOKEN, NODE.id]) {
      expect(lines).not.toContain(secret);
    }
  });

  it.each(NOT_SENDABLE)('sends no request to Gardarr for %s', async (_name, value, reason) => {
    // The service that resolves would refuse most of these already. This must not depend on it.
    const artifact = { type: 'magnet', uri: value };
    const { sending } = service(() => ({ ok: true, value: { artifact } }) as never);
    await expect(sending.send(request())).rejects.toThrow(failing(reason));
    expect(network.received).toEqual([]);
    expect(network.connections).toEqual([]);
  });

  it('sends no request to Gardarr for torrent metadata', async () => {
    const { sending } = service(() => deliver(fakeTorrent(new Uint8Array([100, 101]))));
    await expect(sending.send(request())).rejects.toThrow(failing('ARTIFACT_NOT_MAGNET'));
    expect(network.received).toEqual([]);
  });

  it('passes on that the source did not deliver', async () => {
    const failure = { code: 'NOT_FOUND', message: 'Gone', retryable: false };
    const { sending } = service(() => ({ ok: false, error: failure }) as never);
    await expect(sending.send(request())).resolves.toEqual({ ok: false, failure });
    expect(network.received).toEqual([]);
  });

  it.each([
    ['tags', { tags: ['a,b'] }],
    ['tags', { tags: ['same', 'same'] }],
    ['directory', { directory: '../x' }],
    ['infoHash', { infoHash: WANTED.toUpperCase() }],
  ])('refuses %s that are wrong before it asks anybody', async (field, choices) => {
    const { sending, resolved } = service();
    await expect(sending.send(request(choices))).rejects.toThrow(
      expect.objectContaining({ reason: 'CHOICES_INVALID', issues: [field] }),
    );
    expect(resolved).toEqual([]);
    expect(network.received).toEqual([]);
  });

  it.each([
    ['a node that is gone', { nodeId: nodeId(9) }, 'GARDARR_NODE_UNKNOWN'],
    ['a category that is gone', { categoryId: 'gone' }, 'GARDARR_CATEGORY_UNKNOWN'],
  ])('adds nothing for %s', async (_name, choices, reason) => {
    await expect(service().sending.send(request(choices))).rejects.toThrow(failing(reason));
    expect(gardarr.added()).toEqual([]);
  });

  it('never takes another node for one that is away', async () => {
    gardarr.nodes[0] = { uuid: NODE.id, name: 'attic', status: 'ERRORED' };
    await expect(service().sending.send(request())).rejects.toThrow(
      failing('GARDARR_NODE_INACTIVE'),
    );
    expect(gardarr.added()).toEqual([]);
  });

  it('says what Gardarr did not apply', async () => {
    gardarr.mode = 'without-tags';
    const { sending } = service();
    await expect(sending.send(request({ tags: ['a', 'b'] }))).resolves.toMatchObject({
      outcome: { status: 'sent', missingTags: ['a', 'b'], otherCategory: false },
    });
    expect(gardarr.added()).toHaveLength(1);
  });
});

describe('a torrent that is there already', () => {
  it('is left as it is', async () => {
    gardarr.put(NODE.id, WANTED, { category: 'series', tags: ['mine'] });
    await expect(service().sending.send(request())).resolves.toEqual({
      ok: true,
      outcome: { status: 'already-there' },
    });
    expect(gardarr.added()).toEqual([]);
  });

  it('is found by the beginning of its v2 hash, too', async () => {
    const v2 = `${'c'.repeat(40)}${'d'.repeat(24)}`;
    gardarr.put(NODE.id, 'c'.repeat(40));
    const { sending } = service(() => magnet(magnetOf(WANTED, `&xt=urn:btmh:1220${v2}`)));
    await expect(sending.send(request())).resolves.toMatchObject({
      outcome: { status: 'already-there' },
    });
    expect(gardarr.added()).toEqual([]);
  });

  it('on another node needs the word of the operator', async () => {
    gardarr.put(OTHER_NODE.id, WANTED);
    const { sending } = service();
    await expect(sending.send(request())).resolves.toEqual({
      ok: true,
      outcome: { status: 'needs-confirmation', foundOn: ['cellar'], unchecked: [] },
    });
    expect(gardarr.added()).toEqual([]);
    await expect(sending.send(request({ allowSecondCopy: true }))).resolves.toMatchObject({
      outcome: sent,
    });
    expect(gardarr.has(NODE.id, WANTED)).toBeDefined();
  });

  it('is found under its v2 name even if a later link leaves that out', async () => {
    const v2 = `${'c'.repeat(40)}${'d'.repeat(24)}`;
    let uri = magnetOf(WANTED, `&xt=urn:btmh:1220${v2}`);
    const { sending } = service(() => magnet(uri));
    await sending.send(request());
    gardarr.torrents.clear();
    gardarr.put(NODE.id, 'c'.repeat(40));
    uri = magnetOf(WANTED);
    for (let time = 0; time < 2; time += 1) {
      await expect(sending.send(request({ nodeId: OTHER_NODE.id }))).resolves.toMatchObject({
        outcome: { status: 'needs-confirmation', foundOn: ['attic'] },
      });
    }
    expect(gardarr.added()).toHaveLength(1);
  });

  it('may be on a node that does not answer', async () => {
    gardarr.nodes.push({ uuid: nodeId(3), name: 'shed', status: 'ERRORED' });
    gardarr.broken.add(OTHER_NODE.id);
    await expect(service().sending.send(request())).resolves.toMatchObject({
      outcome: { status: 'needs-confirmation', foundOn: [], unchecked: ['cellar', 'shed'] },
    });
    expect(gardarr.added()).toEqual([]);
  });
});

describe('two requests', () => {
  it('for the same thing are one', async () => {
    const { sending, resolved } = service();
    const results = await Promise.all([sending.send(request()), sending.send(request())]);
    expect(results[0]).toEqual({ ok: true, outcome: sent });
    expect(results[1]).toBe(results[0]);
    expect(resolved).toHaveLength(1);
    expect(gardarr.added()).toHaveLength(1);
  });

  it('for one torrent with other choices add it once', async () => {
    const { sending } = service();
    const results = await Promise.all([
      sending.send(request()),
      sending.send(request({ tags: [] })),
      sending.send(request({ nodeId: OTHER_NODE.id })),
    ]);
    expect(results.map((result) => (result.ok ? result.outcome.status : ''))).toEqual([
      ...['sent', 'already-there', 'needs-confirmation'],
    ]);
    expect(gardarr.added()).toHaveLength(1);
  });

  it('wait for each other, but not in any number', async () => {
    const { sending } = service((id) => magnet(magnetOf(hash(id))));
    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((index) => {
        const releaseId = `r${String(index)}`;
        return sending.send(request({ releaseId, infoHash: hash(releaseId) }));
      }),
    );
    const refused = results.filter(({ status }) => status === 'rejected');
    expect(refused).toEqual([
      { status: 'rejected', reason: expect.objectContaining({ reason: 'GARDARR_BUSY' }) as Error },
    ]);
    expect(gardarr.added()).toHaveLength(4);
  });
});

describe('an answer that proves nothing', () => {
  it.each(['lost', 'silent', 'late'] as const)(
    'is settled by asking for the torrent: %s',
    async (mode) => {
      gardarr.mode = mode;
      await expect(service().sending.send(request())).resolves.toEqual({ ok: true, outcome: sent });
      expect(gardarr.added()).toHaveLength(1);
    },
  );

  it('stays uncertain if the torrent does not appear, and is not sent again too early', async () => {
    gardarr.mode = 'offline';
    const { sending, clock } = service();
    const uncertain = { status: 'uncertain', retryAfterMs: SETTLE_MS };
    await expect(sending.send(request())).resolves.toEqual({ ok: true, outcome: uncertain });
    clock.advance(20_000);
    await expect(sending.check(NODE.id, WANTED)).resolves.toEqual({
      status: 'uncertain',
      retryAfterMs: 40_000,
    });
    gardarr.mode = 'normal';
    await expect(sending.send(request())).rejects.toThrow(
      expect.objectContaining({ reason: 'GARDARR_SEND_PENDING', retryAfterMs: 40_000 }),
    );
    expect(gardarr.added()).toHaveLength(1);

    clock.advance(40_000);
    await expect(sending.check(NODE.id, WANTED)).resolves.toMatchObject({ retryAfterMs: 0 });
    await expect(sending.send(request())).resolves.toMatchObject({ outcome: sent });
    expect(gardarr.added()).toHaveLength(2);
  });

  it('counts as a possible copy when the torrent is sent to another node', async () => {
    gardarr.mode = 'offline';
    const { sending, clock } = service();
    await sending.send(request());
    gardarr.mode = 'normal';
    const elsewhere = request({ nodeId: OTHER_NODE.id });
    await expect(sending.send(elsewhere)).resolves.toMatchObject({
      outcome: { status: 'needs-confirmation', foundOn: [], unchecked: ['attic'] },
    });
    expect(gardarr.added()).toHaveLength(1);
    clock.advance(SETTLE_MS);
    await expect(sending.send(elsewhere)).resolves.toMatchObject({ outcome: sent });
  });

  it('is settled later if the torrent appears after all', async () => {
    gardarr.mode = 'offline';
    const { sending, clock } = service();
    await sending.send(request({ tags: ['a'] }));
    gardarr.put(NODE.id, WANTED, { tags: [] });
    await expect(sending.check(NODE.id, WANTED)).resolves.toEqual({
      status: 'sent',
      missingTags: ['a'],
      otherCategory: false,
    });
    clock.advance(1);
    await expect(sending.send(request())).resolves.toMatchObject({
      outcome: { status: 'already-there' },
    });
  });

  it('is settled under the other name of the torrent, if only the page missed the answer', async () => {
    const v2 = `${'c'.repeat(40)}${'d'.repeat(24)}`;
    const { sending } = service(() => magnet(magnetOf(WANTED, `&xt=urn:btmh:1220${v2}`)));
    await expect(sending.send(request())).resolves.toMatchObject({ outcome: sent });
    gardarr.torrents.clear();
    gardarr.put(NODE.id, 'c'.repeat(40));
    await expect(sending.check(NODE.id, WANTED)).resolves.toEqual({ status: 'already-there' });
  });

  it('after a restart is only known to Gardarr', async () => {
    const { sending } = service();
    await expect(sending.check(NODE.id, WANTED)).resolves.toEqual({
      status: 'uncertain',
      retryAfterMs: 0,
    });
    gardarr.put(NODE.id, WANTED);
    await expect(sending.check(NODE.id, WANTED)).resolves.toEqual({ status: 'already-there' });
    await expect(sending.check(NODE.id, 'nope')).rejects.toThrow(failing('CHOICES_INVALID'));
  });

  it('does not hold up a new attempt if Gardarr has refused the first', async () => {
    gardarr.mode = 'rejected';
    const { sending } = service();
    await expect(sending.send(request())).rejects.toThrow(failing('GARDARR_REJECTED'));
    gardarr.mode = 'normal';
    await expect(sending.send(request())).resolves.toMatchObject({ outcome: sent });
  });
});

describe('a server that stops', () => {
  it('finishes what it has sent, and takes nothing new', async () => {
    const { sending } = service();
    const running = sending.send(request());
    await expect.poll(() => gardarr.requests().length).toBeGreaterThan(0);
    await sending.close(2000);
    await expect(running).resolves.toMatchObject({ outcome: sent });
    await expect(sending.send(request())).rejects.toThrow(failing('GARDARR_BUSY'));
    await expect(sending.check(NODE.id, WANTED)).rejects.toThrow(failing('GARDARR_BUSY'));
  });

  it('gives up a source that does not answer', async () => {
    const { sending } = service(
      (_id, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(signal.reason as Error);
          });
        }),
    );
    const running = sending.send(request());
    running.catch(() => undefined);
    await sending.close(2000);
    await expect(running).rejects.toThrow('stopping');
    expect(network.received).toEqual([]);
  });

  it('does not wait for Gardarr for ever', async () => {
    network.routes.set(`${GARDARR}/v1/workers/`, () => undefined);
    const { sending } = service();
    const running = sending.send(request());
    running.catch(() => undefined);
    await expect.poll(() => network.received.length).toBe(1);
    await sending.close(1);
    await expect(running).rejects.toThrow(failing('GARDARR_UNAVAILABLE'));
  });
});
