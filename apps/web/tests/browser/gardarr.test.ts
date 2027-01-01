import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFixtureNetwork } from '../../../server/tests/support/fixture-network.js';
import {
  GARDARR,
  GARDARR_TOKEN,
  installGardarr,
  NODE,
  OTHER_NODE,
  SETTINGS,
  type FakeGardarr,
} from '../../../server/tests/support/gardarr.js';
import { dataDirectory } from '../../../server/tests/support/plugin-store.js';
import { violations } from '../support/accessibility.js';
import { createUiHarness, find, inPage, PHONE, signIn } from '../support/browser.js';

// The page, the server and its client are real. Gardarr is synthetic, and so are the sources.

const HASH = 'a'.repeat(40);
const ui = await createUiHarness();
const network = await startFixtureNetwork([GARDARR]);
let gardarr: FakeGardarr;
let data: ReturnType<typeof dataDirectory>;
beforeEach(() => {
  gardarr = installGardarr(network);
  data = dataDirectory();
});
afterEach(async () => {
  await ui.stop();
  network.reset();
  data.remove();
});
afterAll(async () => {
  await ui.close();
  await network.close();
});

describe.each([
  ['a wide window', { viewport: { width: 1280, height: 800 }, colorScheme: 'light' }],
  ['a phone', { ...PHONE, colorScheme: 'dark' }],
] as const)('sending to Gardarr on %s', (_name, context) => {
  it('goes from a preset to a torrent, and is accessible all the way', async () => {
    const { open, address, logs } = await ui.start({
      network: network.overrides,
      settings: { gardarr: SETTINGS },
      env: { TRICKSTARR_GARDARR_TOKEN: GARDARR_TOKEN, TRICKSTARR_DATA_DIR: data.root },
    });
    const { page, complaints, requests } = await open('/ui/', context);
    const check = async (where: string): Promise<void> => {
      expect(await violations(page), where).toEqual([]);
      const isTooWide =
        'document.documentElement.scrollWidth > document.documentElement.clientWidth';
      expect(await inPage<boolean>(page, isTooWide), where).toBe(false);
    };
    await signIn(page);

    await page.getByRole('link', { name: 'Presets' }).click();
    await page.getByText('No tricks prepared.').waitFor();
    await check('No presets');
    await page.getByRole('button', { name: 'New preset' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name').fill('Films 4K');
    await dialog.getByLabel('Offered first for').selectOption({ label: 'Movies' });
    await dialog.getByLabel('Node').selectOption({ label: 'attic' });
    await dialog.getByLabel('Category', { exact: true }).selectOption({ label: 'Movies' });
    // The category has filled in its own.
    await dialog.getByLabel('Tags, separated by commas').fill('trickstarr');
    await check('New preset');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await page.getByText('Films 4K was saved.').waitFor();
    await check('Presets');

    await page.getByRole('link', { name: 'Discover', exact: true }).click();
    await find(page, 'lighthouse');
    await page
      .getByRole('button', { name: /The Paper Lighthouse/ })
      .first()
      .click();
    await page.getByRole('button', { name: 'Get the artifact' }).click();
    await page.getByRole('button', { name: 'Send to Gardarr' }).click();
    const form = page.getByRole('dialog', { name: 'Send to Gardarr' });
    await form.getByText('The preset says 2160p').waitFor();
    await check('Send');

    gardarr.put(OTHER_NODE.id, HASH);
    await form.getByRole('button', { name: 'Send to attic' }).click();
    await form.getByText('Already on cellar').waitFor();
    await check('Second copy');
    gardarr.mode = 'offline';
    await form.getByRole('button', { name: 'Send a second copy' }).click();
    await form.getByText('Nobody knows yet whether it arrived').waitFor({ timeout: 10_000 });
    await check('Uncertain');
    gardarr.put(NODE.id, HASH, { tags: ['trickstarr'] });
    await form.getByRole('button', { name: 'Check again' }).click();
    await form.getByText('attic has the torrent').waitFor();
    await check('Sent');
    // Escape leaves the dialog and not the panel below.
    await page.keyboard.press('Escape');
    await form.waitFor({ state: 'hidden' });
    await page.getByText('Sent to attic.').waitFor();

    expect(gardarr.added()).toHaveLength(1);
    expect(gardarr.added()).toMatchObject([{ category: 'Movies', tags: ['trickstarr'] }]);
    expect(complaints).toEqual([]);
    expect(requests.filter((url) => !url.startsWith(address))).toEqual([]);
    expect(await page.content()).not.toContain(GARDARR_TOKEN);
    expect(logs.text()).not.toContain(GARDARR_TOKEN);
  });
});
