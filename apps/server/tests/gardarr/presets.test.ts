import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeLogger } from '@trickstarr/provider-testing';
import { PluginManagementError } from '@trickstarr/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GardarrOptions } from '../../src/application/gardarr/catalog.js';
import { createGardarrPresets } from '../../src/application/gardarr/presets.js';
import { PRESET_LIMITS, type PresetDraft } from '../../src/domain/gardarr.js';
import {
  createPresetFile,
  DAMAGED_FILE,
  EARLIER_FILE,
  MAX_PRESETS_BYTES,
  PRESETS_FILE,
} from '../../src/infrastructure/gardarr/preset-file.js';
import { MOVIES, NODE, nodeId, OTHER_NODE, SERIES } from '../support/gardarr.js';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'trickstarr-presets-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
const at = (name: string) => join(root, name);
const content = (name = PRESETS_FILE) => readFileSync(at(name), 'utf8');

const category = (id: string, name: string) => ({
  ...{ id, name, defaultTags: [], defaultDirectories: [], preferredNodeId: null },
  mediaType: null,
});

/** A server around the same directory. */
function open({ owner = true, lost = false }: { owner?: boolean; lost?: boolean } = {}) {
  const options: GardarrOptions = {
    nodes: [
      { ...NODE, active: true },
      { ...OTHER_NODE, active: false },
    ],
    categories: [category(MOVIES, 'Movies'), category(SERIES, 'series')],
  };
  const state = { options, asked: 0, lost };
  const logger = createFakeLogger();
  const storage = createPresetFile({
    root,
    ownership: owner
      ? {
          assertHeld: () => {
            if (state.lost) throw new PluginManagementError('LOCK_LOST', 'gone');
          },
          release: () => undefined,
        }
      : undefined,
    logger,
  });
  let ids = 0;
  const presets = createGardarrPresets({
    storage,
    catalog: {
      options: () => {
        state.asked += 1;
        return Promise.resolve(state.options);
      },
    },
    newId: () => nodeId((ids += 1)),
  });
  return { presets, storage, state, logger };
}

const draft = (overrides: Partial<PresetDraft> = {}): PresetDraft => ({
  name: 'Movies 4K',
  mediaType: 'movie',
  nodeId: NODE.id,
  categoryId: MOVIES,
  tags: ['trickstarr', '4k'],
  directory: '/downloads/movies/4k',
  ...overrides,
});
const failing = (reason: string) => expect.objectContaining({ reason }) as Error;

describe('presets', () => {
  it('do not exist at first, and nothing is written by reading', async () => {
    await expect(open().presets.list()).resolves.toEqual({
      ...{ condition: 'ready', revision: 'none', presets: [] },
    });
    expect(readdirSync(root)).toEqual([]);
  });

  it('are created with the names that Gardarr has now, and survive a restart', async () => {
    const { revision, presets } = await open().presets.create(draft(), 'none');
    expect(presets).toEqual([
      {
        ...{ id: nodeId(1), name: 'Movies 4K', mediaType: 'movie' },
        node: { id: NODE.id, name: 'attic' },
        category: { id: MOVIES, name: 'Movies' },
        ...{ tags: ['trickstarr', '4k'], directory: '/downloads/movies/4k' },
      },
    ]);
    await expect(open().presets.list()).resolves.toMatchObject({ revision, presets });
    expect(readdirSync(root)).toEqual([PRESETS_FILE]);
  });

  it('can be read again whatever a node or category is called', async () => {
    const { presets, state } = open();
    // The accent joins the letter only after the mark between them is gone.
    state.options = {
      ...state.options,
      nodes: [{ id: NODE.id, name: 'caf\u0065\u200e\u0301', active: true }],
    };
    await presets.create(draft(), 'none');
    await expect(open().presets.list()).resolves.toMatchObject({
      condition: 'ready',
      presets: [{ node: { name: 'caf\u00e9' } }],
    });
  });

  it('are listed by name', async () => {
    const { presets } = open();
    let { revision } = await presets.create(draft({ name: 'series' }), 'none');
    ({ revision } = await presets.create(draft({ name: 'Movies' }), revision));
    const listed = await presets.create(draft({ name: 'anime' }), revision);
    expect(listed.presets.map(({ name }) => name)).toEqual(['anime', 'Movies', 'series']);
  });

  it.each([
    ['name', { name: '' }],
    ['name', { name: ' padded ' }],
    ['name', { name: 'x'.repeat(61) }],
    ['name', { name: 'two\nlines' }],
    ['mediaType', { mediaType: 'music' as never }],
    ['tags', { tags: ['a,b'] }],
    ['tags', { tags: ['same', 'same'] }],
    ['tags', { tags: Array.from({ length: 21 }, (_, index) => `t${String(index)}`) }],
    ['tags', { tags: ['x'.repeat(65)] }],
    ['directory', { directory: 'relative' }],
    ['directory', { directory: '/a/../b' }],
    ['directory', { directory: '/a\u0000' }],
  ])('refuse a wrong %s: %j', async (field, overrides) => {
    const { presets } = open();
    await expect(presets.create(draft(overrides), 'none')).rejects.toThrow(
      expect.objectContaining({ reason: 'PRESET_INVALID', issues: [field] }),
    );
    expect(readdirSync(root)).toEqual([]);
  });

  it('refer only to what Gardarr has', async () => {
    const { presets } = open();
    await expect(presets.create(draft({ nodeId: nodeId(9) }), 'none')).rejects.toThrow(
      failing('GARDARR_NODE_UNKNOWN'),
    );
    await expect(presets.create(draft({ categoryId: 'gone' }), 'none')).rejects.toThrow(
      failing('GARDARR_CATEGORY_UNKNOWN'),
    );
  });

  it('are changed without asking Gardarr if they refer to the same place', async () => {
    const { presets, state } = open();
    const { revision, presets: before } = await presets.create(draft(), 'none');
    const id = before[0]?.id ?? '';
    state.options = { nodes: [], categories: [] };
    const renamed = await presets.update(id, draft({ name: 'UHD' }), revision);
    expect(state.asked).toBe(1);
    expect(renamed.presets).toMatchObject([{ id, name: 'UHD', node: { name: 'attic' } }]);
    // The node is gone, but only the category is another one.
    state.options = { nodes: [], categories: [category(SERIES, 'series')] };
    const moved = await presets.update(id, draft({ categoryId: SERIES }), renamed.revision);
    expect(moved.presets).toMatchObject([{ node: { id: NODE.id }, category: { name: 'series' } }]);
  });

  it('have names of their own, however they are written', async () => {
    const { presets } = open();
    const { revision, presets: before } = await presets.create(draft(), 'none');
    await expect(presets.create(draft({ name: 'movies 4k' }), revision)).rejects.toThrow(
      failing('PRESET_NAME_TAKEN'),
    );
    await expect(
      presets.update(before[0]?.id ?? '', draft({ name: 'MOVIES 4K' }), revision),
    ).resolves.toMatchObject({ presets: [{ name: 'MOVIES 4K' }] });
  });

  it('are removed one at a time', async () => {
    const { presets } = open();
    const first = await presets.create(draft(), 'none');
    const second = await presets.create(draft({ name: 'other' }), first.revision);
    const left = await presets.remove(first.presets[0]?.id ?? '', second.revision);
    expect(left.presets).toMatchObject([{ name: 'other' }]);
    await expect(presets.remove(nodeId(9), left.revision)).rejects.toThrow(
      failing('PRESET_UNKNOWN'),
    );
  });

  it('are not changed by somebody who has not seen the last change', async () => {
    const { presets } = open();
    const { revision } = await presets.create(draft(), 'none');
    for (const change of [
      () => presets.create(draft({ name: 'other' }), 'none'),
      () => presets.update(nodeId(1), draft(), 'none'),
      () => presets.remove(nodeId(1), 'none'),
      () => presets.restore([], 'none'),
      () => presets.recover('nothing', 'none'),
    ]) {
      await expect(change()).rejects.toThrow(failing('PRESETS_CHANGED'));
    }
    const attempts = ['a', 'b', 'c'].map((name) => presets.create(draft({ name }), revision));
    const results = await Promise.allSettled(attempts);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    await expect(presets.list()).resolves.toMatchObject({ presets: { length: 2 } });
  });

  it('have a limit', async () => {
    const { presets } = open();
    const { presets: one } = await presets.create(draft(), 'none');
    const many = Array.from({ length: PRESET_LIMITS.presets }, (_, index) => ({
      ...one[0],
      id: `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
      name: `p${String(index)}`,
    }));
    const { revision } = await presets.restore(many, (await presets.list()).revision);
    await expect(presets.create(draft(), revision)).rejects.toThrow(
      failing('PRESET_LIMIT_REACHED'),
    );
    await expect(presets.restore([...many, one[0]], revision)).rejects.toThrow(
      failing('PRESET_INVALID'),
    );
  });

  it('are restored from an export as a whole or not at all', async () => {
    const { presets } = open();
    const { presets: exported, revision } = await presets.create(draft(), 'none');
    const [one] = exported;
    const { revision: empty } = await presets.remove(one?.id ?? '', revision);
    for (const wrong of [
      'text',
      [{ ...one, extra: true }],
      [{ ...one, id: 'x' }],
      [{ ...one, node: { id: 'x', name: 'n' } }],
      [{ ...one, category: { id: 'x' } }],
      [{ ...one, tags: ['a,b'] }],
      [one, one],
      [one, null],
    ]) {
      await expect(presets.restore(wrong, empty)).rejects.toThrow(failing('PRESET_INVALID'));
    }
    await expect(presets.restore(exported, empty)).resolves.toMatchObject({ presets: exported });
  });
});

describe('the file of the presets', () => {
  it('has a copy of what was there before the last change', async () => {
    const { presets } = open();
    const { revision } = await presets.create(draft(), 'none');
    const before = content();
    const { presets: left } = await presets.remove(nodeId(1), revision);
    expect(left).toEqual([]);
    expect(content(EARLIER_FILE)).toBe(before);
  });

  it.each([
    ['no JSON', '{'],
    ['another shape', '[]'],
    ['no version', JSON.stringify({ presets: [] })],
    ['an unknown field', JSON.stringify({ schemaVersion: 1, presets: [], more: 1 })],
    ['a wrong preset', JSON.stringify({ schemaVersion: 1, presets: [{}] })],
    ['too much', ' '.repeat(MAX_PRESETS_BYTES + 1)],
  ])('is never overwritten if it has %s', async (_name, bytes) => {
    const { presets } = open();
    await presets.create(draft(), 'none');
    const { revision: second } = await presets.list();
    await presets.update(nodeId(1), draft({ name: 'second' }), second);
    writeFileSync(at(PRESETS_FILE), bytes);

    const damaged = await presets.list();
    expect(damaged).toMatchObject({ condition: 'damaged', presets: [], earlier: 1 });
    await expect(presets.create(draft(), damaged.revision)).rejects.toThrow(
      failing('PRESETS_UNREADABLE'),
    );
    expect(content()).toBe(bytes);

    const recovered = await presets.recover('earlier', damaged.revision);
    expect(recovered).toMatchObject({ condition: 'ready', presets: [{ name: 'Movies 4K' }] });
    expect(content(DAMAGED_FILE)).toBe(bytes);
  });

  it('can be started anew', async () => {
    writeFileSync(at(PRESETS_FILE), '{');
    const { presets } = open();
    const { revision, earlier } = await presets.list();
    expect(earlier).toBeUndefined();
    await expect(presets.recover('earlier', revision)).rejects.toThrow(
      failing('PRESETS_UNREADABLE'),
    );
    await expect(presets.recover('nothing', revision)).resolves.toMatchObject({
      condition: 'ready',
      presets: [],
    });
    expect(content(DAMAGED_FILE)).toBe('{');
  });

  it('is told from the next one that cannot be read either', async () => {
    const { presets } = open();
    writeFileSync(at(PRESETS_FILE), ' '.repeat(MAX_PRESETS_BYTES + 1));
    const { revision } = await presets.list();
    await expect(presets.list()).resolves.toMatchObject({ revision });
    const other = 'x'.repeat(MAX_PRESETS_BYTES + 2);
    writeFileSync(at(PRESETS_FILE), other);
    await expect(presets.recover('nothing', revision)).rejects.toThrow(failing('PRESETS_CHANGED'));
    expect(content()).toBe(other);
  });

  it('is missed if there is only the copy', async () => {
    const { presets } = open();
    const { revision } = await presets.create(draft(), 'none');
    await presets.update(nodeId(1), draft({ name: 'second' }), revision);
    rmSync(at(PRESETS_FILE));
    const missing = await presets.list();
    expect(missing).toMatchObject({ condition: 'missing', earlier: 1 });
    await expect(presets.recover('earlier', missing.revision)).resolves.toMatchObject({
      presets: [{ name: 'Movies 4K' }],
    });
    expect(existsSync(at(DAMAGED_FILE))).toBe(false);
  });

  it('of a newer version stays as it is', async () => {
    const newer = JSON.stringify({ schemaVersion: 2, presets: [] });
    writeFileSync(at(PRESETS_FILE), newer);
    const { presets } = open();
    const { condition, revision } = await presets.list();
    expect(condition).toBe('unsupported');
    for (const change of [
      () => presets.create(draft(), revision),
      () => presets.recover('nothing', revision),
    ]) {
      await expect(change()).rejects.toThrow(failing('PRESETS_UNREADABLE'));
    }
    expect(content()).toBe(newer);
  });

  it('is not read through a link', async () => {
    const elsewhere = at('elsewhere');
    writeFileSync(elsewhere, JSON.stringify({ schemaVersion: 1, presets: [] }));
    symlinkSync(elsewhere, at(PRESETS_FILE));
    await expect(open().presets.list()).resolves.toMatchObject({ condition: 'damaged' });
  });

  it('survives what an interrupted change has left behind', async () => {
    mkdirSync(at('.gardarr-presets.earlier.tmp'));
    await expect(open().presets.create(draft(), 'none')).resolves.toMatchObject({
      presets: { length: 1 },
    });
    expect(readdirSync(root)).toEqual([PRESETS_FILE]);
  });

  it('is only read without the right to change the directory', async () => {
    await open().presets.create(draft(), 'none');
    const { presets } = open({ owner: false });
    expect(presets.readOnly).toBe('unavailable');
    const { revision, presets: listed } = await presets.list();
    expect(listed).toHaveLength(1);
    await expect(presets.remove(nodeId(1), revision)).rejects.toThrow(failing('PRESETS_READ_ONLY'));
  });

  it('is not changed once the right is lost', async () => {
    const { presets, state, logger } = open();
    const { revision } = await presets.create(draft(), 'none');
    const before = content();
    state.lost = true;
    // Of the server that has the directory now.
    writeFileSync(at('.gardarr-presets.successor.tmp'), 'half');
    await expect(presets.remove(nodeId(1), revision)).rejects.toThrow(failing('PRESETS_READ_ONLY'));
    expect(content()).toBe(before);
    expect(content('.gardarr-presets.successor.tmp')).toBe('half');
    expect(logger.entries).toMatchObject([{ level: 'error', fields: { reason: 'LOCK_LOST' } }]);
  });

  it('takes no change after it is closed', async () => {
    const { presets, storage } = open();
    const change = presets.create(draft(), 'none');
    await change;
    await storage.close();
    await expect(
      presets.create(draft({ name: 'late' }), (await presets.list()).revision),
    ).rejects.toThrow(failing('GARDARR_BUSY'));
  });
});
