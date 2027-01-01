import type { ResolutionDto } from '@trickstarr/server/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetSearch } from '../../src/discovery/search.js';
import {
  problem,
  provider,
  release,
  resolution,
  results,
  SIGNED_IN,
  status,
} from '../support/data.js';
import { ATTIC, CELLAR, MOVIES, options, preset, presets, SERIES } from '../support/gardarr.js';
import { closeAll, openApp, refreshSession, settle, type Page } from '../support/mount.js';
import { fakeServer, json, pending } from '../support/server.js';

const RESOLVE = 'POST v1/releases/id%20of%20Paper/resolve';
const SEND = 'POST gardarr/torrents';
const CHECK = 'POST gardarr/torrents/check';
const HASH = 'a'.repeat(40);
const SENT = { status: 'sent', missingTags: [], otherCategory: false };

let server: ReturnType<typeof fakeServer>;
beforeEach(async () => {
  server = fakeServer({
    'GET session': SIGNED_IN,
    'GET status': status({ gardarr: true }),
    'GET v1/providers': { providers: [provider('archive')] },
    'POST v1/search': results([release('Paper')]),
    [RESOLVE]: resolution(),
    'GET gardarr/options': options(),
    'GET gardarr/presets': presets([preset('Films')]),
    [SEND]: SENT,
  });
  await refreshSession();
});
afterEach(async () => {
  await closeAll();
  forgetSearch();
  vi.unstubAllGlobals();
});

async function resolved(): Promise<Page> {
  const page = await openApp();
  await page.fill('Title', 'paper');
  await page.submit();
  page.one('ol button').click();
  await settle();
  await page.click('Get the artifact');
  return page;
}
async function open(): Promise<Page> {
  const page = await resolved();
  await page.click('Send to Gardarr');
  return page;
}
const modal = (page: Page) => page.one('dialog');
const text = (page: Page) => modal(page).textContent.replaceAll(/\s+/g, ' ');
const chosen = (page: Page) => {
  const select = page.all('dialog select')[0] as HTMLSelectElement;
  return select.selectedOptions[0]?.textContent.trim();
};
const buttons = (page: Page) =>
  page.all('dialog .modal-actions button').map((button) => button.textContent.trim());

describe('the button beside a magnet link', () => {
  it('is there only if the server can send', async () => {
    server.routes['GET status'] = status();
    const page = await resolved();
    expect(page.text()).toContain('Open in your client');
    expect(page.text()).not.toContain('Gardarr');
    expect(server.calls.some(({ name }) => name.includes('gardarr'))).toBe(false);
  });

  it('stays away if the server does not say what it can do', async () => {
    server.routes['GET status'] = () => json(problem('OVERLOADED', 'Busy'), 503);
    expect((await resolved()).text()).not.toContain('Gardarr');
  });

  it.each<[string, Partial<ResolutionDto>]>([
    ['a magnet link with v2 alone', { infoHashes: { v1: null, v2: 'c'.repeat(64) } }],
    [
      'torrent metadata',
      {
        artifact: {
          ...resolution().artifact,
          type: 'torrent',
          contentBase64: 'ZA==',
          sizeBytes: 1,
        } as never,
      },
    ],
  ])('gives way to an explanation for %s', async (_name, more) => {
    server.routes[RESOLVE] = resolution(more);
    const page = await resolved();
    expect(page.text()).toContain('Gardarr takes only magnet links with a v1 info hash');
    expect(page.all('button').some((button) => button.textContent.includes('Send to'))).toBe(false);
  });
});

describe('sending', () => {
  it('needs a click even if there is only one preset, and names no magnet link', async () => {
    const page = await open();
    expect(chosen(page)).toBe('Films');
    expect(text(page)).toContain('Paper');
    expect(text(page)).toContain('/downloads/movies');
    expect(server.to(SEND)).toHaveLength(0);

    await page.click('Send to attic');
    expect(server.to(SEND).map(({ body }) => body)).toEqual([
      {
        ...{ releaseId: 'id of Paper', infoHash: HASH, nodeId: ATTIC.id, categoryId: MOVIES.id },
        ...{ tags: ['trickstarr'], directory: null, allowSecondCopy: false },
      },
    ]);
    expect(text(page)).toContain('attic has the torrent');
    expect(buttons(page)).toEqual(['Close']);
    page.one('dialog .modal-actions button').click();
    await settle();
    expect(page.all('dialog')).toHaveLength(0);
    expect(page.text()).toContain('Sent to attic.');
  });

  it('offers presets for this kind first, and chooses none if several fit', async () => {
    server.routes['GET gardarr/presets'] = presets([
      preset('Anywhere', { mediaType: null }),
      preset('Films'),
      preset('Shows', { mediaType: 'series', node: CELLAR, category: SERIES }),
    ]);
    const page = await open();
    expect(page.all('dialog optgroup').map((group) => group.getAttribute('label'))).toEqual([
      ...['Movies', 'Anything', 'Other kinds'],
    ]);
    expect(chosen(page)).toBe('None, choose by hand');
    await page.click('Send');
    expect(server.to(SEND)).toHaveLength(0);
    expect(text(page)).toContain('Required');

    const [select] = page.all('dialog select') as HTMLSelectElement[];
    const shows = page.all('dialog option').find((option) => option.textContent.includes('Shows'));
    if (select) select.value = (shows as HTMLOptionElement).value;
    select?.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(text(page)).not.toContain('Required');
    await page.click('Send to cellar');
    expect(server.to(SEND)[0]?.body).toMatchObject({ nodeId: CELLAR.id, categoryId: SERIES.id });
  });

  it('takes changes for this torrent alone', async () => {
    const page = await open();
    await page.fill('Tags, separated by commas', ' a, b,a ,');
    await page.click('+ movie');
    await page.fill('Directory, or empty for that of the category', '/downloads/other');
    await page.click('Send to attic');
    expect(server.to(SEND)[0]?.body).toMatchObject({
      tags: ['a', 'b', 'movie'],
      directory: '/downloads/other',
    });
    expect(server.calls.filter(({ name }) => name.startsWith('POST gardarr/presets'))).toEqual([]);
  });

  it('says what is wrong before it sends anything', async () => {
    const page = await open();
    await page.fill('Directory, or empty for that of the category', '../up');
    await page.fill('Tags, separated by commas', 'x'.repeat(65));
    await page.click('Send to attic');
    expect(text(page)).toContain('An absolute path');
    expect(text(page)).toContain('At most 64 characters');
    expect(server.to(SEND)).toHaveLength(0);
  });

  it('works by hand without any preset, and leads to them', async () => {
    server.routes['GET gardarr/presets'] = presets();
    server.routes['GET gardarr/options'] = options({ nodes: [{ ...ATTIC, active: true }] });
    const page = await open();
    expect(page.link('Add one').getAttribute('href')).toBe('/presets');
    await page.fill('Category', MOVIES.id);
    await page.click('Send to attic');
    expect(server.to(SEND)[0]?.body).toMatchObject({
      nodeId: ATTIC.id,
      tags: ['trickstarr', 'movie'],
    });
  });

  it('warns about another quality and about what is gone', async () => {
    const { artifact } = resolution();
    server.routes[RESOLVE] = resolution({
      artifact: {
        ...artifact,
        metadata: { ...artifact.metadata, attributes: { quality: '1080p' } },
      },
    });
    server.routes['GET gardarr/presets'] = presets([
      preset('Films 4K', { category: { id: 'gone', name: 'Old films' } }),
    ]);
    const page = await open();
    expect(text(page)).toContain('The preset says 2160p, and the release says 1080p.');
    expect(text(page)).toContain('Gardarr has no category Old films any more');
    expect(text(page)).toContain('Old films (gone)');
  });

  it('happens once, whatever is clicked, and is not closed meanwhile', async () => {
    const answer = pending();
    server.routes[SEND] = () => answer.promise;
    const page = await open();
    const button = page.button('Send to attic');
    button.click();
    button.click();
    await settle();
    expect(page.button('Sending…').disabled).toBe(true);
    await page.press('Escape');
    expect(page.all('dialog')).toHaveLength(1);
    answer.resolve(json(SENT));
    await settle();
    expect(server.to(SEND)).toHaveLength(1);
  });

  it('says what was not applied', async () => {
    server.routes[SEND] = { status: 'sent', missingTags: ['4k'], otherCategory: true };
    const page = await open();
    await page.click('Send to attic');
    expect(text(page)).toContain('Missing tags: 4k.');
    expect(text(page)).toContain('The torrent has another category.');
  });

  it('changes nothing about a torrent that is there', async () => {
    server.routes[SEND] = { status: 'already-there' };
    const page = await open();
    await page.click('Send to attic');
    expect(text(page)).toContain('attic has this torrent already');
    expect(buttons(page)).toEqual(['Close']);
  });

  it('asks before it makes a second copy', async () => {
    server.routes[SEND] = {
      status: 'needs-confirmation',
      foundOn: ['cellar'],
      unchecked: ['shed'],
    };
    const page = await open();
    await page.click('Send to attic');
    expect(text(page)).toContain('Already on cellar');
    expect(text(page)).toContain('Nobody can say whether shed has it or is about to get it.');
    server.routes[SEND] = SENT;
    await page.click('Send a second copy');
    expect(server.to(SEND).map(({ body }) => (body as never)['allowSecondCopy'])).toEqual([
      ...[false, true],
    ]);
    expect(text(page)).toContain('attic has the torrent');
  });
});

describe('a torrent whose fate is not known', () => {
  const uncertain = (retryAfterMs: number) => ({ status: 'uncertain', retryAfterMs });

  it('can only be asked about at first, and sent again later', async () => {
    server.routes[SEND] = uncertain(60_000);
    const page = await open();
    await page.click('Send to attic');
    expect(text(page)).toContain('Nobody knows yet whether it arrived');
    expect(text(page)).toContain('possible in 1 min');
    expect(buttons(page)).toEqual(['Close', 'Check again']);

    server.routes[CHECK] = uncertain(0);
    await page.click('Check again');
    expect(server.to(CHECK)[0]?.body).toEqual({ nodeId: ATTIC.id, infoHash: HASH });
    expect(text(page)).toContain('It has probably not arrived');
    server.routes[SEND] = SENT;
    await page.click('Send again');
    expect(text(page)).toContain('attic has the torrent');
  });

  it.each([
    ['the answer got lost', () => Promise.reject(new TypeError('gone'))],
    [
      'an earlier attempt is not settled',
      () => json(problem('GARDARR_SEND_PENDING', 'Earlier', { retryAfterMs: 30_000 }), 409),
    ],
    ['a proxy gave up', () => new Response('<h1>504</h1>', { status: 504 })],
  ])('because %s is no failure', async (_name, answer) => {
    server.routes[SEND] = answer;
    const page = await open();
    await page.click('Send to attic');
    expect(text(page)).toContain('Nobody knows yet');
    server.routes[CHECK] = SENT;
    await page.click('Check again');
    expect(text(page)).toContain('attic has the torrent');
  });

  it('stays so if Gardarr cannot be asked', async () => {
    server.routes[SEND] = uncertain(60_000);
    const page = await open();
    await page.click('Send to attic');
    server.routes[CHECK] = () => json(problem('GARDARR_UNAVAILABLE', 'No answer'), 502);
    await page.click('Check again');
    expect(text(page)).toContain('Gardarr cannot be reached');
    expect(buttons(page)).toContain('Check again');
  });
});

describe('a refusal', () => {
  it('is explained, and leaves the choices for another attempt', async () => {
    server.routes[SEND] = () => json(problem('GARDARR_NODE_INACTIVE', 'Not reachable'), 409);
    const page = await open();
    await page.click('Send to attic');
    expect(text(page)).toContain('The node is away');
    expect(chosen(page)).toBe('Films');
    expect(buttons(page)).toEqual(['Cancel', 'Send to attic']);
  });

  it('by Gardarr is told before there is anything to choose', async () => {
    server.routes['GET gardarr/options'] = () =>
      json(problem('GARDARR_TOKEN_REFUSED', 'Refused'), 502);
    const page = await open();
    expect(text(page)).toContain('Gardarr refuses the token');
    expect(buttons(page)).toEqual(['Cancel']);
    server.routes['GET gardarr/options'] = options();
    await page.click('Try again');
    expect(buttons(page)).toContain('Send to attic');
  });
});
