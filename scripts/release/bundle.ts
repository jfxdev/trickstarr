// The source code as files that a browser can download: one tar archive with the files of the OCI artifact, cut into
// parts, and the checksums of the parts. See docs/adr/031-corresponding-source.md.
//
// The archive depends on nothing but the manifest of the artifact, so another attempt makes the same parts.
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, rmSync } from 'node:fs';
import { open, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

/** A file of a release on GitHub has to be smaller than 2 GiB. */
export const PART_SIZE = 1024 ** 3;

interface Layer {
  readonly digest: string;
  readonly size: number;
  readonly annotations: Readonly<Record<string, string>>;
}

const BLOCK = 512;
/** The room for a name in a header. */
const NAME = 100;

const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** A header of the ustar format, without anything that differs from one computer to another. */
function block(name: string, size: number, type: string): Buffer {
  const bytes = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, width: number) =>
    bytes.write(`${value.toString(8).padStart(width - 1, '0')}\0`, at);
  bytes.write(name.slice(0, NAME), 0);
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  bytes.write('        ', 148);
  bytes.write(type, 156);
  bytes.write('ustar\x0000', 257);
  octal(
    bytes.reduce((sum, byte) => sum + byte, 0),
    148,
    7,
  );
  return bytes;
}

/** What comes before the content of a file. A name that does not fit gets an entry of GNU tar for it first. */
function header(name: string, size: number): Buffer {
  if (!/^[A-Za-z0-9][\w.+~%:-]*$/.test(name)) throw new Error(`Cannot archive ${name}`);
  const file = block(name, size, '0');
  if (name.length <= NAME) return file;
  const long = Buffer.from(`${name}\0`);
  return Buffer.concat([
    block('././@LongLink', long.length, 'L'),
    long,
    padding(long.length),
    file,
  ]);
}

async function* archive(
  layers: readonly Layer[],
  blob: (sha256: string) => string,
): AsyncGenerator<Uint8Array> {
  for (const { digest, size, annotations } of layers) {
    const name = annotations['org.opencontainers.image.title'] ?? '';
    const sha256 = digest.replace('sha256:', '');
    yield header(name, size);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(blob(sha256))) {
      hash.update(chunk as Uint8Array);
      yield chunk as Uint8Array;
    }
    if (hash.digest('hex') !== sha256) throw new Error(`${name} has other content`);
    yield padding(size);
  }
  yield Buffer.alloc(2 * BLOCK);
}

/**
 * Writes `<prefix>.sources.tar.partNN` and `<prefix>.sources.tar.sha256` into `directory`, which is emptied first.
 * `blob` says where the file with a SHA-256 is. Returns the names of what was written.
 */
export async function writeBundle(
  manifest: string,
  blob: (sha256: string) => string,
  directory: string,
  prefix: string,
  partSize = PART_SIZE,
): Promise<readonly string[]> {
  const { layers } = JSON.parse(manifest) as { layers: readonly Layer[] };
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });

  const parts: { name: string; sha256: string }[] = [];
  let part: { file: FileHandle; name: string; hash: ReturnType<typeof createHash> } | undefined;
  let length = 0;
  const close = async () => {
    if (part === undefined) return;
    await part.file.close();
    parts.push({ name: part.name, sha256: part.hash.digest('hex') });
    part = undefined;
    length = 0;
  };
  try {
    for await (const chunk of archive(layers, blob)) {
      for (let offset = 0; offset < chunk.byteLength;) {
        if (part === undefined) {
          const name = `${prefix}.sources.tar.part${String(parts.length).padStart(2, '0')}`;
          const file = await open(join(directory, name), 'w');
          part = { file, name, hash: createHash('sha256') };
        }
        const piece = chunk.subarray(offset, offset + partSize - length);
        await part.file.writeFile(piece);
        part.hash.update(piece);
        offset += piece.byteLength;
        length += piece.byteLength;
        if (length === partSize) await close();
      }
    }
    await close();
  } finally {
    await part?.file.close();
  }

  const list = `${prefix}.sources.tar.sha256`;
  await writeFile(
    join(directory, list),
    parts.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join(''),
  );
  return [...parts.map(({ name }) => name), list];
}
