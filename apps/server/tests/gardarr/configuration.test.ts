import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import { loadSettings } from '../../src/infrastructure/config.js';
import { hasGardarrToken, loadGardarrAccess } from '../../src/infrastructure/gardarr/access.js';
import { gardarrDestination } from '../../src/infrastructure/gardarr/destination.js';
import { GARDARR, GARDARR_LAN, GARDARR_TOKEN, SETTINGS } from '../support/gardarr.js';

const directory = mkdtempSync(join(tmpdir(), 'trickstarr-gardarr-'));
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});
function write(name: string, content: string): string {
  const path = join(directory, name);
  writeFileSync(path, content);
  return path;
}
const configure = (gardarr?: unknown) =>
  loadSettings({
    TRICKSTARR_CONFIG_FILE: write('config.yaml', JSON.stringify({ version: 1, gardarr })),
  }).gardarr;
function issuesOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof AppError) return `${error.code} ${error.issues.join('\n')}`;
    throw error;
  }
  return 'accepted';
}

describe('the section gardarr', () => {
  it('is absent by default', () => {
    expect(configure()).toBeUndefined();
    expect(loadSettings({})).not.toHaveProperty('gardarr');
  });

  it('names one server and its private addresses', () => {
    expect(configure({ url: `https://${GARDARR}` })).toEqual({
      ...{ host: GARDARR, port: 443, privateAddresses: [] },
    });
    expect(
      configure({ url: `https://${GARDARR}:8443/`, privateAddresses: ['10.1.0.0/24'] }),
    ).toEqual({ host: GARDARR, port: 8443, privateAddresses: ['10.1.0.0/24'] });
  });

  it.each([
    ['plain HTTP', { url: `http://${GARDARR}` }],
    ['a path', { url: `https://${GARDARR}/gardarr` }],
    ['an address instead of a name', { url: `https://${GARDARR_LAN}` }],
    ['credentials', { url: `https://user:pass@${GARDARR}` }],
    ['no server', {}],
    ['a token', { ...SETTINGS, token: GARDARR_TOKEN }],
    ['a loopback address', { ...SETTINGS, privateAddresses: ['127.0.0.1'] }],
    ['the metadata address', { ...SETTINGS, privateAddresses: ['169.254.169.254'] }],
    ['a public address', { ...SETTINGS, privateAddresses: ['93.184.215.14'] }],
  ])('refuses %s', (_name, section) => {
    const issues = issuesOf(() => configure(section));
    expect(issues).toMatch(/^CONFIG_INVALID gardarr/);
    expect(issues).not.toContain(GARDARR_TOKEN);
  });

  it('opens the listed addresses and no other private one', () => {
    const policy = gardarrDestination({ port: 443, privateAddresses: [GARDARR_LAN] });
    expect(policy.acceptsAddress(GARDARR_LAN)).toBe(true);
    for (const address of ['192.168.1.31', '10.0.0.1', '127.0.0.1', '169.254.169.254']) {
      expect(policy.acceptsAddress(address), address).toBe(false);
    }
  });
});

describe('the token of Gardarr', () => {
  const settings = { host: GARDARR, port: 443, privateAddresses: [] };
  const NAME = 'TRICKSTARR_GARDARR_TOKEN';

  it('comes from a variable or a file, and is never shown', () => {
    const file = write('token', `${GARDARR_TOKEN}\n`);
    for (const env of [{ [NAME]: GARDARR_TOKEN }, { [`${NAME}_FILE`]: file }]) {
      const access = loadGardarrAccess(env, settings);
      expect(access?.token.authorization()).toBe(`Bearer ${GARDARR_TOKEN}`);
      const printed = `${String(access?.token)} ${JSON.stringify(access)} ${inspect(access, { depth: 9, showHidden: true })}`;
      expect(printed).not.toContain(GARDARR_TOKEN);
    }
  });

  it.each([
    ['is missing', {}, 'is required'],
    ['is empty', { [NAME]: '' }, 'is required'],
    ['is too short', { [NAME]: 'short' }, 'is not a bearer token'],
    ['has a line break', { [NAME]: `${GARDARR_TOKEN}\r\nx: y` }, 'is not a bearer token'],
    ['is set twice', { [NAME]: GARDARR_TOKEN, [`${NAME}_FILE`]: '/x' }, NAME],
    ['cannot be read', { [`${NAME}_FILE`]: join(directory, 'absent') }, NAME],
  ])('stops the start if it %s', (_name, env, message) => {
    const issues = issuesOf(() => loadGardarrAccess(env, settings));
    expect(issues).toMatch(/^SECRETS_INVALID/);
    expect(issues).toContain(message);
    expect(issues).not.toContain(GARDARR_TOKEN);
  });

  it('is not read without the section', () => {
    const env = { [`${NAME}_FILE`]: join(directory, 'absent') };
    expect(loadGardarrAccess(env, undefined)).toBeUndefined();
    expect(hasGardarrToken(env)).toBe(true);
    expect(hasGardarrToken({ ...env, [NAME]: '' })).toBe(true);
    expect(hasGardarrToken({ [NAME]: '' })).toBe(false);
    expect(hasGardarrToken({})).toBe(false);
  });
});
