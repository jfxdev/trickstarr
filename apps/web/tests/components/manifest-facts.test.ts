import { afterEach, describe, expect, it } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import ManifestFacts from '../../src/components/ManifestFacts.vue';
import { preview } from '../support/data.js';

const mounted: { app: App<Element>; host: HTMLElement }[] = [];

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
});

async function render(manifest: ReturnType<typeof preview>['plugin']): Promise<string> {
  const host = document.createElement('div');
  document.body.append(host);
  const app = createApp(ManifestFacts, { manifest });
  app.mount(host);
  mounted.push({ app, host });
  await nextTick();
  return host.textContent.replaceAll(/\s+/g, ' ').trim();
}

describe('ManifestFacts session declarations', () => {
  it('shows redirect hops, external scripts and ad hosts with their scopes', async () => {
    const text = await render({
      ...preview().plugin,
      redirectHops: [
        { source: 'a.example', via: 'jump.example', destination: 'b.example' },
        { source: 'a.example', via: 'a.example', destination: 'b.example', pathPrefix: '/go' },
      ],
      browserScripts: [{ pageHost: 'a.example', host: 'js.example', path: '/a.js' }],
      adHosts: [
        { pageHost: 'a.example', suffix: 'ads.example' },
        { pageHost: 'a.example', host: 'ad.example' },
      ],
    });
    expect(text).toContain('Redirect hops');
    expect(text).toContain('a.example → jump.example → b.example');
    expect(text).toContain('a.example → a.example/go → b.example');
    expect(text).not.toContain('b.example/go');
    expect(text).toContain('External scripts');
    expect(text).toContain('a.example → js.example/a.js');
    expect(text).toContain('Ad hosts');
    expect(text).toContain('a.example → ads.example, *.ads.example, a.example → ad.example');
    expect(text).not.toContain('*.ad.example');
  });

  it('omits optional sections when none are declared', async () => {
    const text = await render(preview().plugin);
    expect(text).not.toContain('Redirect hops');
    expect(text).not.toContain('External scripts');
    expect(text).not.toContain('Ad hosts');
  });
});
