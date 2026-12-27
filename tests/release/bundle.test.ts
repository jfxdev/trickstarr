import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PART_SIZE, writeBundle } from '../../scripts/release/bundle.ts';
import { COMMANDS, type Context } from '../../scripts/release/commands.ts';
import { describeArtifact } from '../../scripts/release/sources.ts';
import { sourcesOf } from './world.ts';

const sha256 = (content: string | Uint8Array) => createHash('sha256').update(content).digest('hex');

let root = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'trickstarr-bundle-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Files as blobs, and the manifest that names them. */
function artifact(files: Record<string, string>) {
  const layers = Object.entries(files).map(([name, content]) => {
    writeFileSync(join(root, sha256(content)), content);
    return {
      digest: `sha256:${sha256(content)}`,
      size: Buffer.byteLength(content),
      annotations: { 'org.opencontainers.image.title': name },
    };
  });
  return JSON.stringify({ layers });
}
const blob = (digest: string) => join(root, digest);

/** The parts, joined and unpacked by the `tar` of this computer. */
function unpack(directory: string, names: readonly string[]) {
  const parts = names.filter((name) => !name.endsWith('.sha256'));
  const archive = join(root, 'all.tar');
  writeFileSync(archive, Buffer.concat(parts.map((name) => readFileSync(join(directory, name)))));
  const target = mkdtempSync(join(root, 'unpacked-'));
  execFileSync('tar', ['-xf', archive, '-C', target]);
  return Object.fromEntries(
    readdirSync(target).map((name) => [name, readFileSync(join(target, name), 'utf8')]),
  );
}

describe('the source code as files to download', () => {
  const FILES = {
    SHA256SUMS: 'sums',
    'a_1.0.dsc': 'x'.repeat(3000),
    'empty-block': 'y'.repeat(512),
  };

  it('keeps every part below the limit of GitHub', () => {
    expect(PART_SIZE).toBeLessThan(2 * 1024 ** 3);
  });

  it('has the files of the artifact, in parts with checksums', async () => {
    const out = join(root, 'out');
    const names = await writeBundle(artifact(FILES), blob, out, 'trickstarr-1', 1000);
    expect(names.slice(0, 2)).toEqual([
      'trickstarr-1.sources.tar.part00',
      'trickstarr-1.sources.tar.part01',
    ]);
    expect(names.at(-1)).toBe('trickstarr-1.sources.tar.sha256');
    expect(readdirSync(out).sort()).toEqual([...names].sort());
    const list = readFileSync(join(out, 'trickstarr-1.sources.tar.sha256'), 'utf8');
    for (const name of names.slice(0, -1)) {
      const content = readFileSync(join(out, name));
      expect(content.byteLength).toBeLessThanOrEqual(1000);
      expect(list).toContain(`${sha256(content)}  ${name}\n`);
    }
    expect(unpack(out, names)).toEqual(FILES);
  });

  it('is the same at every attempt, and leaves nothing of an earlier one', async () => {
    const out = join(root, 'out');
    const manifest = artifact(FILES);
    const first = await writeBundle(manifest, blob, out, 'p', 1024);
    const list = readFileSync(join(out, 'p.sources.tar.sha256'), 'utf8');
    writeFileSync(join(out, 'p.sources.tar.part99'), 'left over');
    expect(await writeBundle(manifest, blob, out, 'p', 1024)).toEqual(first);
    expect(readFileSync(join(out, 'p.sources.tar.sha256'), 'utf8')).toBe(list);
    expect(readdirSync(out)).toHaveLength(first.length);
  });

  it('keeps names that are longer than a header has room for', async () => {
    const files = { [`a${'b'.repeat(100)}.dsc`]: 'long', [`c${'d'.repeat(99)}`]: 'just fits' };
    const out = join(root, 'out');
    const names = await writeBundle(artifact(files), blob, out, 'p');
    expect(unpack(out, names)).toEqual(files);
  });

  it('refuses a file with other content, or a name that leaves the directory', async () => {
    const manifest = artifact({ a: 'good' });
    writeFileSync(blob(sha256('good')), 'evil');
    await expect(writeBundle(manifest, blob, join(root, 'out'), 'p')).rejects.toThrow(
      'a has other content',
    );
    await expect(
      writeBundle(artifact({ '../a': 'b' }), blob, join(root, 'out'), 'p'),
    ).rejects.toThrow('Cannot archive');
  });

  it('is made for a candidate from what Debian has', async () => {
    const content = 'A description';
    writeFileSync(join(root, 'sources.json'), JSON.stringify(sourcesOf(content)));
    const env = {
      SOURCES: join(root, 'sources.json'),
      LAYOUT: join(root, 'layout'),
      BUNDLE: join(root, 'bundle'),
    };
    const lines: string[] = [];
    const context = {
      env,
      download: () =>
        Promise.resolve(
          (async function* () {
            yield await Promise.resolve(Buffer.from(content));
          })(),
        ),
      wait: () => Promise.resolve(),
      log: (line: string) => lines.push(line),
    } as unknown as Context;
    await COMMANDS.bundle?.(context);
    const files = unpack(env.BUNDLE, readdirSync(env.BUNDLE).sort());
    expect(files['tini_0.19.0-3.dsc']).toBe(content);
    expect(files['SHA256SUMS']).toBe(`${sha256(content)}  tini_0.19.0-3.dsc\n`);
    expect(Object.keys(files).sort()).toEqual([
      'README.txt',
      'SHA256SUMS',
      'SOURCES.json',
      'tini_0.19.0-3.dsc',
    ]);
    expect(lines.join()).toContain(describeArtifact(sourcesOf(content)).digest);
    expect(readdirSync(env.BUNDLE)).toContain('trickstarr-candidate.sources.tar.part00');
  });
});
