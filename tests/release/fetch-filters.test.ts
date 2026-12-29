// scripts/fetch-filters.mjs with a small list. A module that is loaded first stands in for the network and the clock.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/fetch-filters.mjs', import.meta.url));
const LIST = '||ads.example^\n';

/** Gives the answers in turn, and the last one again. Every request and every pause goes to the standard output. */
const STAND_IN = `
  const answers = JSON.parse(process.env.ANSWERS);
  globalThis.fetch = async (url) => {
    console.log('GET ' + url);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer === 'reset') throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
    if (answer === 'cut') {
      return new Response(new ReadableStream({ start: (body) => body.error(new Error('terminated')) }));
    }
    return typeof answer === 'number' ? new Response('', { status: answer }) : new Response(answer);
  };
  globalThis.setTimeout = (done, milliseconds) => {
    console.log('WAIT ' + milliseconds / 1000);
    queueMicrotask(done);
  };
`;

let root: string;
let written: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'trickstarr-filters-'));
  const filters = join(root, 'apps/server/assets/filters');
  written = join(filters, 'vendor/list.txt');
  mkdirSync(join(root, 'scripts'));
  mkdirSync(filters, { recursive: true });
  cpSync(script, join(root, 'scripts/fetch-filters.mjs'));
  writeFileSync(join(root, 'stand-in.mjs'), STAND_IN);
  const sha256 = createHash('sha256').update(LIST).digest('hex');
  const list = { name: 'list.txt', url: 'https://lists.example/list.txt', sha256, license: 'none' };
  writeFileSync(join(filters, 'filters.lock.json'), JSON.stringify({ version: 1, lists: [list] }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(...answers: (string | number)[]) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--import', join(root, 'stand-in.mjs'), join(root, 'scripts/fetch-filters.mjs')],
    { encoding: 'utf8', env: { PATH: process.env.PATH, ANSWERS: JSON.stringify(answers) } },
  );
  const lines = stdout.split('\n');
  return {
    status,
    stderr,
    requests: lines.filter((line) => line.startsWith('GET ')).length,
    waits: lines.filter((line) => line.startsWith('WAIT ')).map((line) => Number(line.slice(5))),
  };
}

describe('fetch-filters.mjs', () => {
  it('writes a list that has the pinned digest, with one request', () => {
    expect(run(LIST)).toMatchObject({ status: 0, requests: 1, waits: [] });
    expect(readFileSync(written, 'utf8')).toBe(LIST);
  });

  it.each([503, 429, 'reset', 'cut'])('tries again after %s', (failure) => {
    expect(run(failure, failure, LIST)).toMatchObject({ status: 0, requests: 3, waits: [2, 4] });
    expect(readFileSync(written, 'utf8')).toBe(LIST);
  });

  it('gives up after five attempts, and says why', () => {
    const result = run(503);
    expect(result).toMatchObject({ status: 1, requests: 5, waits: [2, 4, 8, 16] });
    expect(result.stderr).toContain('list.txt: https://lists.example/list.txt answered 503');
    expect(existsSync(written)).toBe(false);
  });

  it('does not repeat a request whose answer is final', () => {
    expect(run(404, LIST)).toMatchObject({ status: 1, requests: 1, waits: [] });
    expect(existsSync(written)).toBe(false);
  });

  it('refuses another content, also after a failure, and does not ask for it again', () => {
    const result = run(503, `${LIST}||more.example^\n`, LIST);
    expect(result).toMatchObject({ status: 1, requests: 2, waits: [2] });
    expect(result.stderr).toContain('list.txt: expected ');
    expect(existsSync(written)).toBe(false);
  });
});
