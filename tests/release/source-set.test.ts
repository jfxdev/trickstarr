// scripts/source-set.sh with a small image and small sources. GitHub is a directory for each release; `gh` changes it,
// and `curl` sees of it what somebody sees who is not signed in.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repository = fileURLToPath(new URL('../..', import.meta.url));

/** $STATE/log has every transfer. A release is a draft while it has the file `.draft`. */
const PROGRAMS = {
  docker: `case "$1 $2" in
    "image inspect")
      id=$(sha256sum < "$STATE/images/$5" | cut -d ' ' -f 1); cp "$STATE/images/$5" "$STATE/images/$id"; echo "$id" ;;
    "run --rm") cat "$STATE/images/\${@: -2:1}"; test -z "\${TAG_MOVES:-}" || echo other=1 > "$STATE/images/first" ;;
  esac`,
  gh: `case "$1 $2" in
    "release view")
      cd "$STATE/releases/$3" 2> /dev/null || { echo "release not found" >&2; exit 1; }
      case "$*" in *isDraft*) test -e .draft && echo true || echo false ;; *databaseId*) echo "$3" ;; esac ;;
    "release create") mkdir "$STATE/releases/$3"; touch "$STATE/releases/$3/.draft"
      case "$*" in *--draft*--latest=false*) ;; *) exit 1 ;; esac ;;
    "release upload")
      for file in "$@"; do case "$file" in /*)
        echo "upload \${file##*/}" >> "$STATE/log"
        cp "$file" "$STATE/releases/$3/"
        case "\${UPLOAD:-}" in
          interrupted) exit 1 ;;
          damaged) echo x >> "$STATE/releases/$3/\${file##*/}" ;;
        esac ;;
      esac; done ;;
    "release edit") case "$*" in *--draft=false*--latest=false*) rm "$STATE/releases/$3/.draft" ;; *) exit 1 ;; esac ;;
    "api repos/"*)
      cd "$STATE/releases/\${2##*/}" 2> /dev/null || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
      case "$2" in */tags/*) test ! -e .draft || exit 1 ;; esac
      for file in *; do
        jq -n --arg name "$file" --arg digest "sha256:$(sha256sum < "$file" | cut -d ' ' -f 1)" '{$name, $digest}'
      done | jq -s '{assets: .}' | jq -r "$4" ;;
    *) echo "unexpected: gh $*" >&2; exit 1 ;;
  esac`,
  curl: `while test $# -gt 0; do case "$1" in
      --output) output=$2; shift ;;
      https://github.com/jfxdev/trickstarr/releases/download/*) path=\${1#*/download/} ;;
      --header | --user | --netrc) echo "signed in" >&2; exit 1 ;;
    esac; shift; done
    test -z "\${PRIVATE:-}" -a ! -e "$STATE/releases/\${path%/*}/.draft" || exit 22
    test -e "$STATE/releases/$path" || exit 22
    cat "$STATE/releases/$path" > "$output"`,
};
// Stands in for the download from Debian: a file for each line of the list, in any order and at any time.
const FETCH = `echo "fetch $1" >> "$STATE/log"; mkdir -p "$2"
  sort -R "$STATE/images/$1" | while read -r line; do echo "source of $line" > "$2/\${line//\\//_}"; done`;

const LIST = 'chromium=156.0-1\nzlib=1:1.3-1\nhttps://github.com/a/b/archive/c.tar.gz\n';
const idOf = (list: string) => createHash('sha256').update(list).digest('hex');
const ID = idOf(LIST);

let work: string;
let state: string;
const asset = (name: string, id = ID) => join(state, 'releases', `sources-${id}`, name);
const log = () =>
  existsSync(join(state, 'log')) ? readFileSync(join(state, 'log'), 'utf8').trim().split('\n') : [];
const image = (name: string, list: string) => {
  writeFileSync(join(state, 'images', name), list);
};
const pin = (id: string) => {
  writeFileSync(join(work, 'Dockerfile'), `FROM x\nARG SOURCE_SET=${id}\nRUN true\n`);
};

function run(args: string[], env: Record<string, string> = {}) {
  const { status, stdout, stderr } = spawnSync('bash', ['scripts/source-set.sh', ...args], {
    cwd: work,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(work, 'bin')}:${process.env['PATH'] ?? ''}`,
      STATE: state,
      TMPDIR: join(work, 'tmp'),
      ...env,
    },
  });
  return { status, out: stdout.trim(), error: stderr };
}
const publish = (name = 'first', env = {}) => run(['publish', name], env);
const check = (env = {}) => run(['check'], env);

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'trickstarr-sources-'));
  state = join(work, 'state');
  for (const directory of ['bin', 'scripts', 'tmp', 'state/images', 'state/releases']) {
    mkdirSync(join(work, directory), { recursive: true });
  }
  const script = (path: string, text: string) => {
    writeFileSync(join(work, path), `#!/bin/bash\n${text}\n`);
    chmodSync(join(work, path), 0o755);
  };
  for (const [name, text] of Object.entries(PROGRAMS)) script(`bin/${name}`, text);
  script('scripts/fetch-sources.sh', FETCH);
  cpSync(join(repository, 'scripts/source-set.sh'), join(work, 'scripts/source-set.sh'));
  image('first', LIST);
  pin(ID);
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('publish', () => {
  it('publishes the source code under the digest of the list, for everybody', () => {
    expect(publish()).toMatchObject({
      status: 0,
      out: `The source code is at https://github.com/jfxdev/trickstarr/releases/tag/sources-${ID}`,
    });
    expect(readFileSync(asset('sources.txt'), 'utf8')).toBe(LIST);
    expect(readdirSync(join(work, 'tmp'))).toEqual([]);

    // As the notes of the release tell people to do it.
    const directory = asset('.');
    execFileSync('sha256sum', ['--check', '--quiet', 'SHA256SUMS'], { cwd: directory });
    execFileSync('bash', ['-c', 'cat sources.tar.* | tar --extract'], { cwd: directory });
    expect(readdirSync(asset('sources'))).toHaveLength(3);
  });

  it('uploads nothing for another version with the same packages', () => {
    publish();
    const before = log();
    image('second', LIST);
    expect(publish('second').status).toBe(0);
    expect(check().status).toBe(0);
    expect(log()).toEqual(before);
    expect(readdirSync(join(state, 'releases'))).toHaveLength(1);
  });

  it('publishes another set if a package has changed, and keeps the first', () => {
    publish();
    const list = LIST.replace('156.0-1', '156.0-2');
    image('second', list);
    pin(idOf(list));
    expect(check().status).not.toBe(0);
    expect(publish('second').status).toBe(0);
    expect(check().status).toBe(0);
    pin(ID);
    expect(check().status).toBe(0);
  });

  it('makes the same archive of the same files', () => {
    publish();
    const first = readFileSync(asset('SHA256SUMS'), 'utf8');
    rmSync(asset('.'), { recursive: true });
    publish();
    expect(readFileSync(asset('SHA256SUMS'), 'utf8')).toBe(first);
  });

  it('takes list and files from one image, also if its tag moves in between', () => {
    expect(publish('first', { TAG_MOVES: 'yes' }).status).toBe(0);
    expect(readFileSync(join(state, 'images/first'), 'utf8')).toBe('other=1\n');
    expect(readFileSync(asset('sources.txt'), 'utf8')).toBe(LIST);
    const files = execFileSync('tar', ['--list', '--file', asset('sources.tar.00')]).toString();
    expect(files).toContain('sources/chromium=156.0-1\n');
    expect(files).not.toContain('other');
  });

  it('goes on after an interrupted upload, which nobody takes for a set', () => {
    expect(publish('first', { UPLOAD: 'interrupted' }).status).not.toBe(0);
    expect(check().status).not.toBe(0);
    expect(publish().status).toBe(0);
    expect(check().status).toBe(0);
  });

  it('never publishes a damaged upload', () => {
    const { status, error } = publish('first', { UPLOAD: 'damaged' });
    expect(status).not.toBe(0);
    expect(error).toContain('The upload is damaged');
    expect(existsSync(asset('.draft'))).toBe(true);
    expect(publish().status).toBe(0);
  });

  it('does not replace a set that is damaged', () => {
    publish();
    const before = log();
    appendFileSync(asset('sources.tar.00'), 'x');
    expect(publish().status).not.toBe(0);
    expect(log()).toEqual(before);
  });
});

describe('check', () => {
  it('fails without the set, and says what to do', () => {
    const { status, error } = check();
    expect(status).not.toBe(0);
    expect(error).toContain('docs/supply-chain.md#publish-the-source-code');
  });

  it.each([
    [
      'a missing file',
      () => {
        rmSync(asset('sources.tar.00'));
      },
    ],
    [
      'a corrupt file',
      () => {
        appendFileSync(asset('sources.tar.00'), 'x');
      },
    ],
    [
      'another list',
      () => {
        appendFileSync(asset('sources.txt'), 'tini=1\n');
      },
    ],
    [
      'missing checksums',
      () => {
        rmSync(asset('SHA256SUMS'));
      },
    ],
    [
      'empty checksums',
      () => {
        writeFileSync(asset('SHA256SUMS'), '');
      },
    ],
  ])('fails with %s', (_name, damage) => {
    publish();
    expect(check().status).toBe(0);
    damage();
    expect(check().status).not.toBe(0);
  });

  it('fails if people who are not signed in cannot download it', () => {
    publish();
    const { status, error } = check({ PRIVATE: 'yes' });
    expect(status).not.toBe(0);
    expect(error).toContain('Cannot download');
  });
});
