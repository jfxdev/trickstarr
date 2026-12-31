import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  plugin,
  plugins,
  pluginVersion,
  preview,
  problem,
  SIGNED_IN,
  SIGNED_OUT,
  status,
} from '../support/data.js';
import { closeAll, openApp, refreshSession, settle, type Page } from '../support/mount.js';
import { fakeServer, json, pending } from '../support/server.js';

let server: ReturnType<typeof fakeServer>;
beforeEach(async () => {
  server = fakeServer({
    'GET session': SIGNED_IN,
    'GET status': status({ pluginMode: 'managed' }),
    'GET plugins': plugins(),
    'GET v1/providers': { providers: [] },
  });
  await refreshSession();
});
afterEach(async () => {
  vi.useRealTimers();
  await closeAll();
  vi.unstubAllGlobals();
});

const DIGEST = `sha256:${'e'.repeat(64)}`;
const two = [
  pluginVersion('1.0.0'),
  pluginVersion('1.1.0', { artifactSha256: 'd'.repeat(64), manifestSha256: 'f'.repeat(64) }),
];
const row = (page: Page, id: string): HTMLElement => {
  const found = page.all('.row').find((element) => element.textContent.includes(id));
  if (found === undefined) throw new Error(`No row for ${id}`);
  return found;
};
const openPlugin = async (page: Page, id: string): Promise<void> => {
  row(page, id).click();
  await settle();
};
/** The buttons of the dialog, which can have the names of those below it. */
const inDialog = async (page: Page, name: string): Promise<void> => {
  const button = page
    .all('dialog button')
    .find((element) => element.textContent.trim() === name) as HTMLButtonElement | undefined;
  if (button === undefined) throw new Error(`The dialog has no button ${name}`);
  expect(button.disabled).toBe(false);
  button.click();
  await settle();
};
const dialogButton = (page: Page, name: string) =>
  page
    .all('dialog button')
    .find((element) => element.textContent.trim() === name) as HTMLButtonElement;
const approve = async (page: Page): Promise<void> => {
  page.one<HTMLInputElement>('dialog input[type="checkbox"]').click();
  await settle();
};

describe('the list', () => {
  it('shows what the server says about each plugin, and infers nothing', async () => {
    server.routes['GET plugins'] = plugins({
      restartRequired: true,
      removed: [{ id: 'gone', version: '3.0.0', state: 'draining', activeCalls: 1 }],
      plugins: [
        plugin('one'),
        plugin('two', {
          state: 'version-pending',
          desiredVersion: '1.1.0',
          pendingActivation: true,
          versions: two,
        }),
        plugin('three', { state: 'failed', activeVersion: null, failure: 'CRASHED' }),
        plugin('four', { state: 'disabled', enabled: false, activeVersion: null }),
        // As while its process is started again.
        plugin('five', { state: 'activation-pending', pendingActivation: true }),
      ],
    });
    const page = await openApp('/plugins');
    const textOf = (id: string) => row(page, id).textContent.replaceAll(/\s+/g, ' ');
    expect(textOf('one')).toContain('Running');
    expect(textOf('two')).toContain('Running is 1.0.0 →, chosen is 1.1.0');
    expect(textOf('two')).toContain('Other version running');
    expect(textOf('three')).toContain('Failed');
    expect(textOf('three')).not.toMatch(/running/i);
    expect(textOf('four')).toContain('Disabled');
    expect(textOf('five')).toContain('Starting');
    expect(page.text()).toContain('gone 3.0.0 Draining');
    expect(page.text()).toContain('until Trickstarr restarts. It cannot do that itself.');
    expect(page.text()).toContain('are not sandboxed');
    expect(
      page.all('button').filter((b) => /restart/i.test(b.textContent) && !b.matches('.row')),
    ).toHaveLength(0);
  });

  it.each([
    ['manual', 'Plugins come from the configuration file', 0],
    ['managed', 'has no catalog', 1],
    ['declarative', 'No plugins are declared', 0],
  ] as const)('explains an empty list in %s mode', async (mode, text, installs) => {
    server.routes['GET plugins'] = plugins({ mode });
    const page = await openApp('/plugins');
    expect(page.text()).toContain(text);
    const names = page.all('main button').map(({ textContent }) => textContent.trim());
    expect(names.filter((name) => name === 'Install')).toHaveLength(installs);
  });

  it('keeps what it knows if the store cannot be read, and says so', async () => {
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one')] });
    const page = await openApp('/plugins');
    server.routes['GET plugins'] = () =>
      json(
        problem('STORE_UNAVAILABLE', 'The plugin store cannot be used', { details: ['corrupt'] }),
        503,
      );
    await page.click('Refresh');
    expect(page.text()).toContain('The plugin store cannot be used.');
    expect(page.text()).toContain('corrupt');
    expect(row(page, 'one').textContent).toContain('Running');
  });

  it('asks again while something is on its way, and stops when it is done or left', async () => {
    server.routes['GET plugins'] = plugins({
      plugins: [
        plugin('one', {
          state: 'draining',
          enabled: false,
          activeCalls: 2,
          pendingActivation: true,
        }),
      ],
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    expect(page.text()).toContain('Calls still running: 2');
    const asked = server.to('GET plugins').length;
    server.routes['GET plugins'] = plugins({
      removed: [{ id: 'one', version: '1.0.0', state: 'draining', activeCalls: 1 }],
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(server.to('GET plugins')).toHaveLength(asked + 1);
    // Nothing goes on by itself after a failure.
    server.routes['GET plugins'] = plugins({
      plugins: [
        plugin('one', { state: 'failed', failure: 'START_TIMEOUT', pendingActivation: true }),
      ],
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(server.to('GET plugins')).toHaveLength(asked + 2);
    expect(row(page, 'one').textContent).toContain('Failed');
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.to('GET plugins')).toHaveLength(asked + 2);
  });

  it('does not ask again for what only a restart changes', async () => {
    server.routes['GET plugins'] = plugins({
      restartRequired: true,
      plugins: [plugin('one', { state: 'activation-pending', pendingActivation: true })],
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    await openApp('/plugins');
    const asked = server.to('GET plugins').length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(server.to('GET plugins')).toHaveLength(asked);
  });
});

describe('the details of a plugin', () => {
  it('show versions, origin and digests, and never call a matching digest a publisher', async () => {
    server.routes['GET plugins'] = plugins({
      plugins: [
        plugin('one', {
          previousVersion: '1.0.0',
          desiredVersion: '1.1.0',
          activeVersion: '1.1.0',
          versions: [
            pluginVersion('1.1.0', {
              source: {
                type: 'npm',
                registry: 'registry.npmjs.org',
                package: '@scope/one',
                version: '1.1.0',
                integrity: 'sha512-x',
              },
            }),
            pluginVersion('1.0.0', {
              source: {
                type: 'github',
                repository: 'owner/one',
                tag: 'v1',
                asset: 'one.tgz',
                assetSha256: 'd'.repeat(64),
              },
            }),
            pluginVersion('0.9.0', { compatible: false }),
          ],
        }),
      ],
    });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    const [newest, older, oldest] = page
      .all('.panel section[aria-label^="Version"]')
      .map((element) => element.textContent.replaceAll(/\s+/g, ' '));
    expect(newest).toContain('running, chosen');
    expect(newest).toContain('@scope/one@1.1.0 from registry.npmjs.org');
    expect(newest).toContain('sha512-x');
    expect(newest).toContain('Publisher Not verified'.replace(' ', ''));
    expect(newest).not.toContain('Remove');
    expect(older).toContain('one.tgz of owner/one v1');
    expect(older).toContain(`sha256:${'d'.repeat(64)}`);
    expect(older).toContain('Use 1.0.0');
    expect(older).not.toContain('Remove 1.0.0');
    expect(oldest).toContain('Does not fit this server');
    expect(page.button('Use 0.9.0').disabled).toBe(true);
    expect(page.button('Remove 0.9.0').disabled).toBe(false);
    expect(page.button('Roll back to 1.0.0').disabled).toBe(false);
  });

  it('offer no rollback without a previous version', async () => {
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one')] });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    expect(page.all('button').some((b) => b.textContent.includes('Roll back'))).toBe(false);
  });
});

describe('changing a plugin', () => {
  const start = async (more: Parameters<typeof plugin>[1] = {}): Promise<Page> => {
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one', more)] });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    return page;
  };

  it('disables it once that is confirmed, after saying what that means', async () => {
    const page = await start();
    await page.click('Disable');
    expect(server.to('POST plugins/one/disable')).toHaveLength(0);
    expect(page.one('dialog').textContent).toContain('The installed versions are kept');
    server.routes['POST plugins/one/disable'] = plugins({
      plugins: [plugin('one', { enabled: false, state: 'disabled', activeVersion: null })],
    });
    await inDialog(page, 'Disable');
    const [call] = server.to('POST plugins/one/disable');
    expect(new Headers(call?.init.headers).get('x-csrf-token')).toBe('token-1');
    expect(page.all('dialog')).toHaveLength(0);
    expect(page.text()).toContain('one is disabled');
    expect(page.text()).not.toContain('Restart required');
    expect(page.button('Enable').disabled).toBe(false);
  });

  it('does nothing if that is cancelled, by button or Escape', async () => {
    const page = await start();
    await page.click('Remove');
    await inDialog(page, 'Cancel');
    await page.click('Remove');
    page
      .one('dialog')
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    await settle();
    expect(page.all('dialog')).toHaveLength(0);
    // The panel below is still open.
    expect(page.button('Remove').isConnected).toBe(true);
    expect(server.calls.filter(({ init }) => init.method === 'DELETE')).toHaveLength(0);
  });

  it('enables it', async () => {
    const page = await start({ enabled: false, state: 'disabled', activeVersion: null });
    await page.click('Enable');
    expect(page.one('dialog').textContent).toContain('no sandbox');
    server.routes['POST plugins/one/enable'] = plugins({ plugins: [plugin('one')] });
    await inDialog(page, 'Enable');
    expect(page.text()).toContain('one is enabled');
  });

  it('does not call it a success if it cannot be started, and offers another try', async () => {
    const page = await start({ enabled: false, state: 'disabled', activeVersion: null });
    await page.click('Enable');
    server.routes['POST plugins/one/enable'] = plugins({
      plugins: [plugin('one', { state: 'failed', activeVersion: null, failure: 'IMPORT_FAILED' })],
    });
    await inDialog(page, 'Enable');
    expect(page.text()).not.toContain('one is enabled');
    expect(page.one('.panel [role="alert"]').textContent).toContain(
      '1.0.0 does not run: import failed',
    );
    expect(page.button('Disable').disabled).toBe(false);
    server.routes['POST plugins/one/enable'] = plugins({ plugins: [plugin('one')] });
    await page.click('Try again');
    await inDialog(page, 'Enable');
    expect(page.text()).toContain('one is enabled');
    expect(page.all('.panel [role="alert"]')).toHaveLength(0);
  });

  it('rolls back to the version that it names', async () => {
    const page = await start({
      desiredVersion: '1.1.0',
      previousVersion: '1.0.0',
      state: 'version-pending',
      versions: two,
    });
    await page.click('Roll back to 1.0.0');
    server.routes['POST plugins/one/rollback'] = plugins({
      plugins: [plugin('one', { versions: two })],
    });
    await inDialog(page, 'Roll back');
    expect(server.to('POST plugins/one/rollback')[0]?.body).toEqual({ version: '1.0.0' });
    expect(page.text()).toContain('one was rolled back');
  });

  it('recovers an SDK-incompatible plugin through Update to a compatible installed version', async () => {
    const versions = [
      pluginVersion('1.0.0', { sdk: '^0.2.0', compatible: false }),
      ...two.slice(1),
    ];
    const page = await start({
      state: 'failed',
      activeVersion: null,
      failure: 'SDK_INCOMPATIBLE',
      versions,
    });
    expect(page.text()).toContain('1.0.0 does not run: sdk incompatible');
    expect(page.text()).toContain('Does not fit this server');
    expect(page.text()).toContain('Fits this server');
    await page.click('Use 1.1.0');
    await approve(page);
    server.routes['POST plugins/one/update'] = plugins({
      plugins: [plugin('one', { activeVersion: '1.1.0', desiredVersion: '1.1.0', versions })],
    });
    await inDialog(page, 'Use this version');
    expect(server.to('POST plugins/one/update')[0]?.body).toMatchObject({ version: '1.1.0' });
    expect(page.all('.panel [role="alert"]')).toHaveLength(0);
  });

  it('uses another version only after its digests were approved', async () => {
    const page = await start({ versions: two });
    await page.click('Use 1.1.0');
    expect(page.one('dialog').textContent).toContain('d'.repeat(64));
    expect(dialogButton(page, 'Use this version').disabled).toBe(true);
    await approve(page);
    server.routes['POST plugins/one/update'] = plugins({
      plugins: [
        plugin('one', {
          state: 'version-pending',
          desiredVersion: '1.1.0',
          failure: 'START_TIMEOUT',
          versions: two,
        }),
      ],
    });
    await inDialog(page, 'Use this version');
    expect(server.to('POST plugins/one/update')[0]?.body).toEqual({
      version: '1.1.0',
      approval: {
        trusted: true,
        artifactSha256: 'd'.repeat(64),
        manifestSha256: 'f'.repeat(64),
      },
    });
    expect(page.text()).toContain('Other version running');
    expect(page.text()).toContain('1.1.0 does not run: start timeout');
    expect(page.text()).toContain('Other plugins go on');
  });

  it('removes a version, and then everything', async () => {
    const page = await start({ versions: two });
    await page.click('Remove 1.1.0');
    server.routes['DELETE plugins/one/versions/1.1.0'] = plugins({ plugins: [plugin('one')] });
    await inDialog(page, 'Remove');
    expect(page.text()).toContain('Version 1.1.0 of one was removed');

    await page.click('Remove');
    server.routes['DELETE plugins/one'] = plugins({
      removed: [{ id: 'one', version: '1.0.0', state: 'draining', activeCalls: 1 }],
    });
    await inDialog(page, 'Remove');
    await settle();
    expect(page.all('.panel')).toHaveLength(0);
    expect(page.text()).toContain('one was removed');
    expect(page.text()).toContain('Removed, finishing calls');
  });

  it('shows why the server refused, and then what is there now', async () => {
    const page = await start({
      previousVersion: '0.9.0',
      versions: [pluginVersion('1.0.0'), pluginVersion('0.9.0')],
    });
    await page.click('Roll back to 0.9.0');
    server.routes['POST plugins/one/rollback'] = () =>
      json(problem('ROLLBACK_UNAVAILABLE', 'There is no such version to go back to'), 409);
    await inDialog(page, 'Roll back');
    expect(page.one('dialog [role="alert"]').textContent).toContain('ROLLBACK_UNAVAILABLE');
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one')] });
    await inDialog(page, 'Cancel');
    expect(page.all('button').some((b) => b.textContent.includes('Roll back'))).toBe(false);
  });

  it('cannot be left while the server is at work', async () => {
    const page = await start();
    await page.click('Disable');
    const answer = pending();
    server.routes['POST plugins/one/disable'] = () => answer.promise;
    await inDialog(page, 'Disable');
    expect(dialogButton(page, 'Working…').disabled).toBe(true);
    page.one('dialog').dispatchEvent(new Event('cancel', { cancelable: true }));
    await settle();
    expect(page.all('dialog')).toHaveLength(1);
    answer.resolve(json(plugins()));
    await settle();
    expect(page.all('dialog')).toHaveLength(0);
  });

  it('fetches a new token once if another tab has signed in, and signs out if the session is over', async () => {
    const page = await start();
    await page.click('Disable');
    server.routes['GET session'] = { ...SIGNED_IN, csrfToken: 'token-2' };
    server.routes['POST plugins/one/disable'] = ({ init }: { init: RequestInit }) =>
      new Headers(init.headers).get('x-csrf-token') === 'token-2'
        ? json(problem('UNAUTHORIZED', 'Sign in to continue'), 401)
        : json(problem('FORBIDDEN', 'The request carries no valid CSRF token'), 403);
    const before = server.to('POST plugins/one/disable').length;
    server.routes['GET session'] = { ...SIGNED_IN, csrfToken: 'token-2' };
    await inDialog(page, 'Disable');
    expect(server.to('POST plugins/one/disable')).toHaveLength(before + 2);
    server.routes['GET session'] = SIGNED_OUT;
    await settle();
    expect(page.all('dialog')).toHaveLength(0);
    expect(page.one('#password').isConnected).toBe(true);
  });
});

describe('installing', () => {
  const start = async (): Promise<Page> => {
    const page = await openApp('/plugins');
    await page.click('Install');
    return page;
  };
  const fromNpm = async (page: Page): Promise<void> => {
    await page.fill('Package', ' @scope/one ');
    await page.fill('Exact version', '1.0.0');
    await page.submit();
  };

  it('leads from npm over the review to the result', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = preview();
    await fromNpm(page);
    expect(server.to('POST plugin-previews')[0]?.body).toEqual({
      source: { type: 'npm', package: '@scope/one', version: '1.0.0' },
    });
    const review = page.one('dialog').textContent;
    expect(review).toContain('Integrity verified');
    expect(review).toContain('Publisher not verified');
    expect(review).toContain('Operator approval required');
    expect(review).toContain('in a process of its own');
    expect(review).toContain('source.example');
    expect(review).toContain(DIGEST);

    expect(dialogButton(page, 'Install').disabled).toBe(true);
    await approve(page);
    server.routes['POST plugin-installations'] = {
      state: plugins({
        plugins: [plugin('one', { state: 'disabled', enabled: false, activeVersion: null })],
      }),
    };
    await inDialog(page, 'Install');
    expect(server.to('POST plugin-installations')[0]?.body).toEqual({
      source: { type: 'npm', package: '@scope/one', version: '1.0.0' },
      approval: { trusted: true, archiveDigest: DIGEST },
    });
    expect(page.one('dialog').textContent).toContain('one 1.0.0 is installed');
    expect(page.one('dialog').textContent).toContain('Open the plugin to enable it.');
    // Nothing is enabled by itself.
    expect(server.calls.some(({ name }) => name.includes('enable'))).toBe(false);
    await inDialog(page, 'Open the plugin');
    expect(page.button('Enable').disabled).toBe(false);
  });

  const registry = (page: Page) => page.one<HTMLSelectElement>('dialog select');
  const choose = async (page: Page, id: string): Promise<void> => {
    registry(page).value = id;
    registry(page).dispatchEvent(new Event('change'));
    await settle();
  };
  const FORGE = { id: 'forge', host: 'git.example' };
  /** An installed plugin of a private registry. */
  const fromForge = () =>
    plugins({
      plugins: [
        plugin('one', {
          versions: [
            pluginVersion('1.0.0', {
              source: {
                type: 'npm',
                registry: FORGE.host,
                package: '@scope/one',
                version: '1.0.0',
                integrity: 'sha512-x',
              },
            }),
          ],
        }),
      ],
    });

  it('offers private registries only if there are any, and names the chosen one', async () => {
    expect((await start()).all('dialog select')).toHaveLength(0);
    await closeAll();
    server.routes['GET status'] = status({ pluginMode: 'managed', pluginRegistries: [FORGE] });
    const page = await start();
    expect([...registry(page).options].map(({ text }) => text)).toEqual(['npm', 'forge']);
    expect(registry(page).value).toBe('');
    await choose(page, 'forge');
    server.routes['POST plugin-previews'] = preview();
    await fromNpm(page);
    expect(server.to('POST plugin-previews')[0]?.body).toEqual({
      source: { type: 'npm', registry: 'forge', package: '@scope/one', version: '1.0.0' },
    });
  });

  it('gets another version from the registry that an installed plugin came from', async () => {
    server.routes['GET status'] = status({
      pluginMode: 'managed',
      pluginRegistries: [{ id: 'other', host: 'other.example' }, FORGE],
    });
    server.routes['GET plugins'] = fromForge();
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    await page.click('Get another version');
    expect(registry(page).value).toBe('forge');
  });

  it.each([
    ['is not configured any more', []],
    ['could be one of two', [FORGE, { ...FORGE, id: 'second' }]],
  ])(
    'never falls back to the public registry when the private one %s',
    async (_name, pluginRegistries) => {
      server.routes['GET status'] = status({ pluginMode: 'managed', pluginRegistries });
      server.routes['GET plugins'] = fromForge();
      const page = await openApp('/plugins');
      await openPlugin(page, 'one');
      await page.click('Get another version');
      await page.fill('Exact version', '1.1.0');
      await page.submit();
      expect(registry(page).getAttribute('aria-invalid')).toBe('true');
      expect(server.to('POST plugin-previews')).toHaveLength(0);
      // It can be meant, but somebody has to say so.
      await choose(page, '');
      server.routes['POST plugin-previews'] = preview();
      await page.submit();
      expect(server.to('POST plugin-previews')[0]?.body).toEqual({
        source: { type: 'npm', package: '@scope/one', version: '1.1.0' },
      });
    },
  );

  describe('from a private registry', () => {
    const versions = (more: object = {}) => ({
      registry: 'forge',
      package: '@scope/one',
      versions: [
        { version: '2.0.0', prerelease: false, installable: false, installed: false },
        { version: '1.1.0', prerelease: false, installable: true, installed: false },
        { version: '1.0.0', prerelease: false, installable: true, installed: true },
      ],
      truncated: false,
      ...more,
    });
    const VERSIONS = 'POST plugin-versions';
    const finders = (page: Page) =>
      page.all('dialog button').filter((button) => button.textContent.trim() === 'Find versions');
    const list = (page: Page) => page.all('dialog select')[1] as HTMLSelectElement | undefined;
    const typed = (page: Page) =>
      page.all('dialog input[type="text"]').map((field) => (field as HTMLInputElement).value)[1];
    const open = async (): Promise<Page> => {
      server.routes['GET status'] = status({ pluginMode: 'managed', pluginRegistries: [FORGE] });
      const page = await start();
      await choose(page, 'forge');
      return page;
    };

    it('lists versions on request only, and fills in the chosen one', async () => {
      const page = await open();
      expect(dialogButton(page, 'Find versions').disabled).toBe(true);
      await page.fill('Package', ' @scope/one ');
      expect(server.to(VERSIONS)).toHaveLength(0);
      server.routes[VERSIONS] = versions();
      dialogButton(page, 'Find versions').focus();
      await inDialog(page, 'Find versions');
      expect(server.to(VERSIONS).map(({ body }) => body)).toEqual([
        { source: { type: 'npm', registry: 'forge', package: '@scope/one' } },
      ]);
      // Nothing is chosen for anybody.
      expect(typed(page)).toBe('');
      const select = list(page);
      expect(document.activeElement).toBe(select);
      expect(
        [...(select?.options ?? [])].map(({ text, disabled }) => [text.trim(), disabled]),
      ).toEqual([
        ['2.0.0, no SHA-512 digest', true],
        ['1.1.0', false],
        ['1.0.0, installed', false],
      ]);
      if (select) select.value = '1.1.0';
      select?.dispatchEvent(new Event('change'));
      await settle();
      expect(typed(page)).toBe('1.1.0');
      server.routes['POST plugin-previews'] = preview();
      await page.submit();
      expect(server.to('POST plugin-previews')[0]?.body).toEqual({
        source: { type: 'npm', registry: 'forge', package: '@scope/one', version: '1.1.0' },
      });
    });

    it('lists nothing for the public registry or an unclear one', async () => {
      const page = await open();
      expect(finders(page)).toHaveLength(1);
      await choose(page, '');
      expect(finders(page)).toHaveLength(0);
      await closeAll();
      server.routes['GET status'] = status({
        pluginMode: 'managed',
        pluginRegistries: [FORGE, { ...FORGE, id: 'second' }],
      });
      server.routes['GET plugins'] = fromForge();
      await refreshSession();
      const other = await openApp('/plugins');
      await openPlugin(other, 'one');
      await other.click('Get another version');
      expect(finders(other)).toHaveLength(0);
      await choose(other, 'second');
      server.routes[VERSIONS] = versions({ registry: 'second' });
      await inDialog(other, 'Find versions');
      expect(server.to(VERSIONS)[0]?.body).toEqual({
        source: { type: 'npm', registry: 'second', package: '@scope/one' },
      });
    });

    it('still takes a version by hand if listing fails', async () => {
      const page = await open();
      await page.fill('Package', '@scope/one');
      server.routes[VERSIONS] = () => json(problem('SOURCE_REFUSED', 'refused'), 502);
      await inDialog(page, 'Find versions');
      expect(page.one('dialog').textContent).toContain('The source refused the request');
      expect(list(page)).toBeUndefined();
      server.routes['POST plugin-previews'] = preview();
      await page.fill('Exact version', '1.0.0');
      await page.submit();
      expect(server.to('POST plugin-previews')).toHaveLength(1);
    });

    it('keeps the list if a cancelled request ends after it', async () => {
      const page = await open();
      await page.fill('Package', '@scope/one');
      // The first one is refused, and waits for another token, which nobody cancels.
      const session = pending();
      server.routes[VERSIONS] = () => json(problem('FORBIDDEN', 'refused'), 403);
      server.routes['GET session'] = () => session.promise;
      await inDialog(page, 'Find versions');
      expect(server.to('GET session').length).toBeGreaterThan(1);
      await page.fill('Package', '@scope/two');
      server.routes[VERSIONS] = versions();
      await inDialog(page, 'Find versions');
      expect(list(page)?.options).toHaveLength(3);
      session.resolve(json(SIGNED_IN));
      await settle();
      expect(list(page)?.options).toHaveLength(3);
    });

    it('forgets the list when it is about another package, and drops an answer that is late', async () => {
      const page = await open();
      await page.fill('Package', '@scope/one');
      server.routes[VERSIONS] = versions({ truncated: true });
      await inDialog(page, 'Find versions');
      expect(page.text()).toContain('Versions found: 3, the newest');
      await page.fill('Package', '@scope/two');
      expect(list(page)).toBeUndefined();

      server.routes[VERSIONS] = () => pending().promise;
      await inDialog(page, 'Find versions');
      expect(dialogButton(page, 'Preview').disabled).toBe(true);
      await inDialog(page, 'Finding…');
      expect(server.to(VERSIONS)).toHaveLength(2);
      await page.fill('Package', '@scope/three');
      expect(server.to(VERSIONS)[1]?.init.signal?.aborted).toBe(true);
      expect(dialogButton(page, 'Preview').disabled).toBe(false);
      await inDialog(page, 'Find versions');
      await inDialog(page, 'Stop');
      expect(server.to(VERSIONS)[2]?.init.signal?.aborted).toBe(true);
    });
  });

  it('names what is missing, and asks for a file of a release', async () => {
    const page = await start();
    await page.submit();
    expect(page.all('dialog .issue')).toHaveLength(2);
    await page.click('GitHub release');
    expect(page.all('dialog .issue')).toHaveLength(3);
    await page.fill('Repository', 'owner/one');
    await page.fill('Release tag', 'v1.0.0');
    await page.fill('File of the release', 'one.tgz');
    await page.fill('Digest from the author, if you have it', DIGEST);
    server.routes['POST plugin-previews'] = preview({
      integrity: {
        sha256: 'e'.repeat(64),
        sha512: 'x',
        published: 'absent',
        expected: 'verified',
        limitations: ['UPLOADED'],
      },
    });
    await page.submit();
    expect(server.to('POST plugin-previews')[0]?.body).toEqual({
      source: { type: 'github', repository: 'owner/one', tag: 'v1.0.0', asset: 'one.tgz' },
      expectedDigest: DIGEST,
    });
    expect(page.one('dialog').textContent).toContain('the digest that you entered');
  });

  it('sends a file twice and keeps it no longer than that', async () => {
    const page = await start();
    await page.click('File');
    await page.submit();
    expect(page.all('dialog .issue')).toHaveLength(1);
    const file = new File(['archive'], 'one.tgz');
    const input = page.one<HTMLInputElement>('input[type="file"]');
    Object.defineProperty(input, 'files', { value: [file] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    server.routes['POST plugin-previews/upload'] = preview({
      source: { type: 'local' },
      integrity: {
        sha256: 'e'.repeat(64),
        sha512: 'x',
        published: 'absent',
        expected: 'absent',
        limitations: ['UPLOADED'],
      },
    });
    await page.submit();
    expect(page.one('dialog').textContent).toContain('Integrity not verified');
    await approve(page);
    const install = `POST plugin-installations/upload?archiveDigest=${encodeURIComponent(DIGEST)}&trusted=true`;
    server.routes[install] = { state: plugins({ plugins: [plugin('one')] }) };
    await inDialog(page, 'Install');
    for (const name of ['POST plugin-previews/upload', install]) {
      const [call] = server.to(name);
      expect(call?.init.body).toBe(file);
      expect(new Headers(call?.init.headers).get('content-type')).toBe('application/gzip');
    }
    expect(page.one('dialog').textContent).toContain('is installed');
  });

  it('refuses to go on if the archive is not the expected one', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = () =>
      json(problem('DIGEST_MISMATCH', 'The archive is not the expected one'), 422);
    await fromNpm(page);
    const alert = page.one('dialog [role="alert"]').textContent;
    expect(alert).toContain('Do not trust this content');
    expect(page.all('dialog input[type="checkbox"]')).toHaveLength(0);
  });

  it('keeps integrity, publisher and approval apart, and names what was not checked', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = preview({
      publisher: {
        identity: 'unverified',
        limitations: ['NPM_SIGNATURE_NOT_CHECKED', 'NPM_PROVENANCE_NOT_CHECKED'],
      },
    });
    await fromNpm(page);
    const trust = page.one('[aria-label="Trust"]').textContent;
    expect(trust).toContain('Integrity verified');
    expect(trust).toContain('Publisher not verified');
    expect(trust).toContain('Operator approval required');
    expect(trust).toContain(
      'The registry signature was not checked. An attestation of the build, if there is one, was not checked.',
    );
  });

  it('shows what the manifest says about its maintainers and its end, as text', async () => {
    const page = await start();
    const { plugin: manifest } = preview();
    server.routes['POST plugin-previews'] = preview({
      plugin: {
        ...manifest,
        maintainers: [{ name: '<b>Ada</b>', contact: 'ada@example.invalid' }],
        deprecation: {
          since: '0.9.0',
          message: 'No longer maintained.',
          removalDate: '2027-01-01',
          replacementId: 'other',
        },
      },
    });
    await fromNpm(page);
    const text = page.one('dialog').textContent.replaceAll(/\s+/g, ' ');
    expect(text).toMatch(/Needs SDK ?\^0.5.0 ?Fits this server/);
    expect(text).toContain('<b>Ada</b> (ada@example.invalid)');
    expect(text).toContain('Since 0.9.0. No longer maintained. Support ends on 2027-01-01.');
    expect(text).toContain('Replaced by other.');
    expect(page.all('dialog b')).toHaveLength(0);
  });

  it('shows no review of a plugin that does not fit the server', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = () =>
      json(
        problem('SDK_INCOMPATIBLE', 'The plugin cannot be used', { details: ['needs ^9'] }),
        422,
      );
    await fromNpm(page);
    const alert = page.one('dialog [role="alert"]').textContent;
    expect(alert).toContain('The plugin does not fit this server');
    expect(alert).toContain('needs ^9');
    expect(page.one('dialog').textContent).toContain('Step 1 of 3');
  });

  it('asks for a new approval after going back, and after a failed installation keeps the review', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = preview();
    await fromNpm(page);
    await approve(page);
    server.routes['POST plugin-installations'] = () =>
      json(problem('DIGEST_MISMATCH', 'The archive is not the approved one'), 422);
    await inDialog(page, 'Install');
    expect(page.one('dialog').textContent).toContain('DIGEST_MISMATCH');
    await inDialog(page, 'Back');
    await page.submit();
    expect(page.one<HTMLInputElement>('dialog input[type="checkbox"]').checked).toBe(false);
  });

  it.each([
    ['conflict', 'installed with other content', false],
    ['installed', 'only repairs damaged files', true],
    ['new-version', 'Which one runs does not change', true],
  ] as const)('explains the relation to the store: %s', async (installation, text, installable) => {
    const page = await start();
    server.routes['POST plugin-previews'] = preview({ installation });
    await fromNpm(page);
    expect(page.one('dialog').textContent.replaceAll(/\s+/g, ' ')).toContain(text);
    const actions = page.all('dialog button').map((element) => element.textContent.trim());
    expect(actions.includes('Install')).toBe(installable);
  });

  it('can be stopped while it waits, and stops when the dialog is closed', async () => {
    const page = await start();
    server.routes['POST plugin-previews'] = () => pending().promise;
    await fromNpm(page);
    await inDialog(page, 'Stop');
    expect(server.to('POST plugin-previews')[0]?.init.signal?.aborted).toBe(true);
    await inDialog(page, 'Preview');
    await page.click('Close');
    expect(server.to('POST plugin-previews')[1]?.init.signal?.aborted).toBe(true);
    expect(page.all('dialog')).toHaveLength(0);
  });

  it('starts from the source of an installed plugin, without guessing a version', async () => {
    server.routes['GET plugins'] = plugins({
      plugins: [
        plugin('one', {
          versions: [
            pluginVersion('1.0.0', {
              source: {
                type: 'npm',
                registry: 'registry.npmjs.org',
                package: '@scope/one',
                version: '1.0.0',
                integrity: 'sha512-x',
              },
            }),
          ],
        }),
      ],
    });
    const page = await openApp('/plugins');
    await openPlugin(page, 'one');
    await page.click('Get another version');
    const values = page.all('dialog input[type="text"]').map((e) => (e as HTMLInputElement).value);
    expect(values).toEqual(['@scope/one', '', '']);
    server.routes['POST plugin-previews'] = preview({
      installation: 'new-version',
      version: '1.1.0',
    });
    await page.fill('Exact version', '1.1.0');
    await page.submit();
    await approve(page);
    server.routes['POST plugin-installations'] = {
      state: plugins({ plugins: [plugin('one', { versions: two })] }),
    };
    await inDialog(page, 'Install');
    expect(page.one('dialog').textContent).toContain('The chosen version is still 1.0.0');
  });
});

describe('recovery', () => {
  it('says that the status is missing, keeps the list usable, and appears after a refresh', async () => {
    server.routes['GET plugins'] = plugins({ plugins: [plugin('one')] });
    const recovered = server.routes['GET status'];
    server.routes['GET status'] = () => json(problem('UNAVAILABLE', 'Not now'), 503);
    const page = await openApp('/plugins');
    expect(page.text()).toContain('Plugin recovery is unavailable');
    expect(page.text()).toContain('Not now.');
    expect(row(page, 'one').textContent).toContain('Running');
    expect(page.text()).not.toContain('Check next startup');

    server.routes['GET status'] = recovered;
    await page.click('Refresh');
    expect(page.text()).not.toContain('Plugin recovery is unavailable');
    expect(page.text()).toContain('Check next startup');
    expect(server.to('GET plugins')).toHaveLength(2);
  });

  it('shows preflight failures and successful checks', async () => {
    server.routes['GET status'] = status({ safeMode: true, pluginMode: 'managed' });
    server.routes['GET plugins/maintenance/preflight'] = () =>
      json(
        problem('PREFLIGHT_FAILED', 'Plugin management failed', { details: ['SDK mismatch'] }),
        422,
      );
    const page = await openApp('/plugins');
    expect(page.text()).toContain('Safe mode is on');
    expect(page.one('a[download]').getAttribute('href')).toContain('/plugins/maintenance/backup');
    await page.click('Check next startup');
    expect(page.text()).toContain('SDK mismatch');
    server.routes['GET plugins/maintenance/preflight'] = {
      configVersion: 1,
      lockfileVersion: 1,
      migrationAvailable: true,
      backupVersion: 1,
      incompatible: [{ id: 'one', version: '1.0.0', sdk: '^0.2.0' }],
    };
    await page.click('Check next startup');
    expect(page.text()).toContain('Preflight passed');
    expect(page.text()).toContain('one 1.0.0 needs SDK ^0.2.0 and will not run.');
    expect(page.text()).not.toContain('SDK mismatch');
    await page.click('Refresh');
    expect(page.text()).not.toContain('will not run');
  });

  it('requires a fresh confirmation for each backup and refreshes the list after restore', async () => {
    server.routes['GET status'] = status({ safeMode: true, pluginMode: 'managed' });
    server.routes['POST plugins/maintenance/restore?trusted=true'] = () =>
      new Response(null, { status: 204 });
    const page = await openApp('/plugins');
    const file = page.one<HTMLInputElement>('input[type="file"]');
    const restore = page.one<HTMLButtonElement>('button[type="submit"]');
    const trust = page.one<HTMLInputElement>('main input[type="checkbox"]');
    const select = (name: string) => {
      Object.defineProperty(file, 'files', {
        configurable: true,
        value: [new File(['bytes'], name)],
      });
      file.dispatchEvent(new Event('change'));
    };
    expect(restore.disabled).toBe(true);
    select('first.backup');
    await settle();
    trust.click();
    await settle();
    expect(restore.disabled).toBe(false);
    select('second.backup');
    await settle();
    expect(restore.disabled).toBe(true);
    trust.click();
    await settle();
    const previous = server.to('GET plugins').length;
    await page.click('Restore backup');
    expect(page.text()).toContain('Backup restored');
    expect(server.to('GET plugins')).toHaveLength(previous + 1);
  });
});
