import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetFeatures, hasGardarr, loadFeatures } from '../../src/app/features.js';
import { problem, provider, SIGNED_IN, status } from '../support/data.js';
import { ATTIC, CELLAR, MOVIES, options, preset, presets, SERIES } from '../support/gardarr.js';
import { closeAll, openApp, refreshSession, settle, type Page } from '../support/mount.js';
import { fakeServer, json, pending } from '../support/server.js';

const FILMS = preset('Films', { directory: '/downloads/movies' });
const SHOWS = preset('Shows', { mediaType: null, node: CELLAR, category: SERIES, tags: [] });
let server: ReturnType<typeof fakeServer>;
beforeEach(async () => {
  server = fakeServer({
    'GET session': SIGNED_IN,
    'GET status': status({ gardarr: true }),
    'GET v1/providers': { providers: [provider('archive')] },
    'GET gardarr/options': options(),
    'GET gardarr/presets': presets([FILMS, SHOWS]),
    'GET gardarr/tags': { tags: ['4k', 'movie', 'trickstarr'] },
  });
  await refreshSession();
});
afterEach(async () => {
  await closeAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const rows = (page: Page) =>
  page.all('ul[aria-label="Presets"] button').map((row) => row.textContent.replaceAll(/\s+/g, ' '));
async function openPreset(name: string): Promise<Page> {
  const page = await openApp('/presets');
  page
    .all('ul[aria-label="Presets"] button')
    .find((row) => row.textContent.includes(name))
    ?.click();
  await settle();
  return page;
}
const value = (page: Page, label: string): string => {
  const found = page.all('dialog label').find(({ textContent }) => textContent.trim() === label);
  return page.one<HTMLInputElement>(`[id="${found?.getAttribute('for') ?? ''}"]`).value;
};
const isDisabled = (page: Page, name: string) => page.button(name).disabled;

describe('the page of the presets', () => {
  it('is in the navigation only if Gardarr is configured', async () => {
    const page = await openApp();
    expect(page.link('Presets').getAttribute('href')).toBe('/presets');
    await closeAll();
    server.routes['GET status'] = status();
    await refreshSession();
    const other = await openApp();
    expect(other.all('nav a').map((link) => link.textContent.trim())).not.toContain('Presets');
  });

  it('is asked for again on the next page, until the server has said whether there is one', async () => {
    server.routes['GET status'] = () => json(problem('OVERLOADED', 'Busy'), 503);
    const page = await openApp();
    expect(page.all('nav a').map((link) => link.textContent.trim())).not.toContain('Presets');
    server.routes['GET status'] = status({ gardarr: true });
    await page.click('Providers');
    expect(page.link('Presets').getAttribute('href')).toBe('/presets');
    const asked = server.to('GET status').length;
    await page.click('Discover');
    expect(server.to('GET status')).toHaveLength(asked);
  });

  it('is not taken from an answer for a session that is over', async () => {
    const late = pending();
    server.routes['GET status'] = () => late.promise;
    const asked = loadFeatures();
    forgetFeatures();
    server.routes['GET status'] = status();
    await loadFeatures();
    late.resolve(json(status({ gardarr: true })));
    await asked;
    expect(hasGardarr.value).toBe(false);
  });

  it('does not exist without Gardarr', async () => {
    server.routes['GET status'] = status();
    const page = await openApp('/presets');
    expect(document.title).toBe('Not found · trickstarr.');
    expect(page.router.currentRoute.value.path).toBe('/presets');
    expect(server.calls.some(({ name }) => name.includes('gardarr'))).toBe(false);
  });

  it('opens if the server does not say whether there is Gardarr', async () => {
    server.routes['GET status'] = () => json(problem('OVERLOADED', 'Busy'), 503);
    expect(rows(await openApp('/presets'))).toHaveLength(2);
  });

  it('lists what is chosen for each', async () => {
    const page = await openApp('/presets');
    expect(document.title).toBe('Presets · trickstarr.');
    expect(rows(page)).toEqual([
      expect.stringMatching(/Films.*attic · Movies.*trickstarr.*Movies/),
      expect.stringMatching(/Shows.*cellar · series.*Anything/),
    ]);
  });

  it('says that there are none', async () => {
    server.routes['GET gardarr/presets'] = presets();
    const page = await openApp('/presets');
    expect(page.text()).toContain('No tricks prepared.');
    expect(isDisabled(page, 'Export')).toBe(true);
  });

  it('marks what Gardarr does not have any more', async () => {
    server.routes['GET gardarr/options'] = options({ nodes: [{ ...ATTIC, active: true }] });
    const page = await openApp('/presets');
    expect(rows(page)[1]).toContain('Out of date');
    expect(rows(page)[0]).not.toContain('Out of date');
  });

  it('lists them while Gardarr is away, and lets them be renamed', async () => {
    server.routes['GET gardarr/options'] = () =>
      json(problem('GARDARR_UNAVAILABLE', 'No answer'), 502);
    const page = await openPreset('Films');
    expect(page.text()).toContain('Gardarr cannot be reached');
    expect(isDisabled(page, 'New preset')).toBe(true);
    const renamed = { ...FILMS, name: 'Cinema' };
    server.routes[`POST gardarr/presets/${FILMS.id}/update`] = presets([renamed], {
      revision: 'r2',
    });
    await page.fill('Name', 'Cinema');
    await page.click('Save');
    expect(rows(page)).toEqual([expect.stringContaining('Cinema')]);
  });
});

describe('a preset', () => {
  it('is added with what was chosen', async () => {
    const page = await openApp('/presets');
    await page.click('New preset');
    await page.click('Save');
    expect(page.all('dialog .issue')).toHaveLength(3);
    expect(document.activeElement?.getAttribute('aria-invalid')).toBe('true');

    await page.fill('Name', ' Films 4K ');
    await page.fill('Offered first for', 'movie');
    await page.fill('Category', MOVIES.id);
    expect(value(page, 'Node')).toBe(ATTIC.id);
    expect(value(page, 'Tags, separated by commas')).toBe('trickstarr, movie');
    await page.fill('Tags, separated by commas', 'trickstarr');
    await page.click('Show the tags of Gardarr');
    await page.click('+ 4k');
    await page.fill('Directory, or empty for that of the category', '/downloads/movies/4k');
    server.routes['POST gardarr/presets'] = presets([preset('Films 4K')], { revision: 'r2' });
    await page.click('Save');
    expect(server.to('POST gardarr/presets').map(({ body }) => body)).toEqual([
      {
        revision: 'r1',
        preset: {
          ...{ name: 'Films 4K', mediaType: 'movie', nodeId: ATTIC.id, categoryId: MOVIES.id },
          ...{ tags: ['trickstarr', '4k'], directory: '/downloads/movies/4k' },
        },
      },
    ]);
    expect(page.all('dialog')).toHaveLength(0);
    expect(page.text()).toContain('Films 4K was saved.');
  });

  it('keeps what was chosen before the category', async () => {
    const page = await openApp('/presets');
    await page.click('New preset');
    await page.fill('Node', CELLAR.id);
    await page.fill('Tags, separated by commas', 'mine');
    await page.fill('Category', MOVIES.id);
    expect(value(page, 'Node')).toBe(CELLAR.id);
    expect(value(page, 'Tags, separated by commas')).toBe('mine');
  });

  it('gets no node from a category that prefers one that is gone', async () => {
    server.routes['GET gardarr/options'] = options({
      nodes: [
        { ...CELLAR, active: true },
        { id: 'shed', name: 'shed', active: true },
      ],
    });
    const page = await openApp('/presets');
    await page.click('New preset');
    await page.fill('Category', MOVIES.id);
    expect(value(page, 'Node')).toBe('');
  });

  it('shows the tags of Gardarr only when asked, and says why it cannot', async () => {
    const page = await openPreset('Films');
    expect(server.to('GET gardarr/tags')).toHaveLength(0);
    server.routes['GET gardarr/tags'] = () => json(problem('GARDARR_BUSY', 'Busy'), 503);
    await page.click('Show the tags of Gardarr');
    expect(page.text()).toContain('Too much is going on');
  });

  it('is duplicated under another name', async () => {
    const page = await openPreset('Films');
    await page.click('Duplicate');
    server.routes['POST gardarr/presets'] = presets([FILMS, preset('Films copy')]);
    await page.click('Save');
    expect(server.to('POST gardarr/presets')[0]?.body).toMatchObject({
      preset: { name: 'Films copy', nodeId: ATTIC.id, directory: '/downloads/movies' },
    });
  });

  it('is deleted after a second click', async () => {
    const page = await openPreset('Shows');
    const path = `DELETE gardarr/presets/${SHOWS.id}?revision=r1`;
    server.routes[path] = presets([FILMS]);
    await page.click('Delete…');
    expect(page.text()).toContain('Delete Shows?');
    await page.click('Keep it');
    await page.click('Delete…');
    expect(server.to(path)).toHaveLength(0);
    await page.click('Delete');
    expect(rows(page)).toHaveLength(1);
    expect(page.text()).toContain('Shows was deleted.');
  });

  it('shows what somebody else has changed', async () => {
    const page = await openPreset('Films');
    server.routes[`POST gardarr/presets/${FILMS.id}/update`] = () =>
      json(problem('PRESETS_CHANGED', 'The presets were changed in the meantime'), 409);
    await page.click('Save');
    expect(page.text()).toContain('Somebody else has changed the presets');
    server.routes['GET gardarr/presets'] = presets([SHOWS], { revision: 'r2' });
    await page.click('Cancel');
    expect(rows(page)).toEqual([expect.stringContaining('Shows')]);
  });

  it('is never saved over a change that the form does not show', async () => {
    const later = pending();
    const page = await openApp('/presets');
    server.routes['GET gardarr/presets'] = () => later.promise;
    page.button('Refresh').click();
    page.all('ul[aria-label="Presets"] button')[0]?.click();
    await settle();
    // Somebody else has renamed it, and the page hears of it while the form is open.
    later.resolve(json(presets([{ ...FILMS, name: 'Cinema' }], { revision: 'r2' })));
    await settle();
    const update = `POST gardarr/presets/${FILMS.id}/update`;
    server.routes[update] = () => json(problem('PRESETS_CHANGED', 'Changed'), 409);
    await page.click('Save');
    expect(server.to(update)[0]?.body).toMatchObject({ revision: 'r1' });
  });

  it('can only be looked at if nothing can be written', async () => {
    server.routes['GET gardarr/presets'] = presets([FILMS], { readOnly: 'busy' });
    const page = await openPreset('Films');
    expect(page.text()).toContain('Another server uses the same data directory.');
    expect(isDisabled(page, 'New preset')).toBe(true);
    expect(page.one<HTMLFieldSetElement>('dialog fieldset').disabled).toBe(true);
    expect(
      page.all('dialog .modal-actions button').map((button) => button.textContent.trim()),
    ).toEqual(['Close']);
  });
});

describe('the file of the presets', () => {
  it('is recovered from the earlier copy, or started anew', async () => {
    server.routes['GET gardarr/presets'] = presets([], { condition: 'damaged', earlier: 2 });
    const page = await openApp('/presets');
    expect(page.text()).toContain('The file with the presets is damaged');
    expect(isDisabled(page, 'New preset')).toBe(true);
    server.routes['POST gardarr/presets/recover'] = () =>
      json(problem('PRESETS_READ_ONLY', 'No space'), 409);
    await page.click('Start with none');
    expect(page.text()).toContain('The presets cannot be changed');
    server.routes['POST gardarr/presets/recover'] = presets([FILMS, SHOWS]);
    await page.click('Go back to the earlier copy (2)');
    expect(server.to('POST gardarr/presets/recover').map(({ body }) => body)).toEqual([
      { revision: 'r1', from: 'nothing' },
      { revision: 'r1', from: 'earlier' },
    ]);
    expect(rows(page)).toHaveLength(2);
  });

  it.each([
    ['missing', 'The file with the presets is gone'],
    ['unsupported', 'From a newer version'],
  ] as const)('is explained if it is %s', async (condition, title) => {
    server.routes['GET gardarr/presets'] = presets([], { condition });
    expect((await openApp('/presets')).text()).toContain(title);
  });

  async function choose(page: Page, content: string): Promise<void> {
    const field = page.one<HTMLInputElement>('input[type="file"]');
    Object.defineProperty(field, 'files', { value: [new File([content], 'p.json')] });
    Object.defineProperty(field, 'value', { value: '', writable: true });
    field.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
  }

  it('is exported and comes back after a look at it', async () => {
    const page = await openApp('/presets');
    let saved: Blob | undefined;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      saved = blob as Blob;
      return 'blob:x';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await page.click('Export');
    const content = (await saved?.text()) ?? '';
    expect(JSON.parse(content)).toEqual({ schemaVersion: 1, presets: [FILMS, SHOWS] });

    await choose(page, content);
    expect(page.text()).toContain('This replaces all 2 presets with the 2 of the file.');
    server.routes['POST gardarr/presets/import'] = () =>
      json(problem('PRESET_INVALID', 'These are no presets'), 400);
    await page.click('Replace');
    expect(page.text()).toContain('The preset is not valid');
    server.routes['POST gardarr/presets/import'] = presets([SHOWS]);
    await page.click('Replace');
    expect(server.to('POST gardarr/presets/import')[1]?.body).toEqual({
      revision: 'r1',
      presets: [FILMS, SHOWS],
    });
    expect(rows(page)).toHaveLength(1);
  });

  it('replaces only the presets that the operator was asked about', async () => {
    const later = pending();
    const page = await openApp('/presets');
    server.routes['GET gardarr/presets'] = () => later.promise;
    page.button('Refresh').click();
    await choose(page, JSON.stringify({ schemaVersion: 1, presets: [SHOWS] }));
    later.resolve(json(presets([FILMS], { revision: 'r2' })));
    await settle();
    expect(page.text()).toContain('This replaces all 2 presets with the 1 of the file.');
    server.routes['POST gardarr/presets/import'] = () =>
      json(problem('PRESETS_CHANGED', 'Changed'), 409);
    await page.click('Replace');
    expect(server.to('POST gardarr/presets/import')[0]?.body).toMatchObject({ revision: 'r1' });
  });

  it.each([
    ['no JSON', '{'],
    ['something else', '{"schemaVersion":1}'],
    ['a newer format', '{"schemaVersion":2,"presets":[]}'],
    ['nothing', 'null'],
    ['too much', ' '.repeat(256 * 1024 + 1)],
  ])('is not taken from a file with %s', async (_name, content) => {
    const page = await openApp('/presets');
    await choose(page, content);
    expect(page.text()).toContain('This file has no presets');
    expect(page.all('dialog')).toHaveLength(0);
  });
});
