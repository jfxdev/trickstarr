// scripts/release.sh with a real repository of Git. GitHub, the container registry and npm are small programs that
// keep their state in files.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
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

const repository = fileURLToPath(new URL('../..', import.meta.url));
const REVISION = 'org.opencontainers.image.revision';

/** $STATE/log has every change, $STATE/images the tags of the registry, and $STATE/npm what npm has. */
const PROGRAMS = {
  date: 'echo "$TODAY"',
  gh: `case "$1 $2" in
    "api repos/owner/name/git/refs")
      for value in "$@"; do case "$value" in ref=*) ref=\${value#ref=} ;; sha=*) sha=\${value#sha=} ;; esac; done
      git show-ref --quiet "$ref" && { echo "Reference already exists" >&2; exit 1; }
      git update-ref "$ref" "$sha"; echo "tag \${ref#refs/tags/}" >> "$STATE/log" ;;
    "api repos/owner/name/git/ref/tags/"*) git rev-parse "refs/tags/\${2##*/}" ;;
    "release view") test -e "$STATE/release-$3" ;;
    "release create") touch "$STATE/release-$3"; echo "release $3 $*" >> "$STATE/log" ;;
    *) echo "unexpected: gh $*" >&2; exit 1 ;;
  esac`,
  skopeo: `if test -n "\${REGISTRY_ERROR:-}"; then echo "$REGISTRY_ERROR" >&2; exit 1; fi
  for value in "$@"; do case "$value" in docker://*) image=\${value##*[:]} ;; esac; done
  case "$1 $2" in
    "inspect --no-tags") cat "$STATE/images/$image" 2> /dev/null || { echo "manifest unknown" >&2; exit 1; } ;;
    "inspect --raw") cat "$STATE/images/$image" ;;
    "copy --quiet") echo "$GITHUB_SHA" > "$STATE/images/$image"; echo "push $image" >> "$STATE/log" ;;
  esac`,
  curl: `for value in "$@"; do case "$value" in https://registry.npmjs.org/*) path=\${value#*.org/} ;; esac; done
  if test -n "\${NPM_STATUS:-}"; then printf '%s' "$NPM_STATUS"
  elif grep -qxF "$path" "$STATE/npm"; then printf 200; else printf 404; fi`,
  npm: `echo "npm $*" >> "$STATE/log"; test -z "\${NPM_FAILS:-}"`,
};

let work: string;
let state: string;
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: work, encoding: 'utf8' }).trim();
const commit = (message: string) => {
  git('commit', '--quiet', '--allow-empty', '--message', message);
  return git('rev-parse', 'HEAD');
};
const log = () => {
  const lines = existsSync(join(state, 'log')) ? readFileSync(join(state, 'log'), 'utf8') : '';
  return lines.split('\n').filter((line) => line !== '');
};
const npmHas = (...paths: string[]) => {
  writeFileSync(join(state, 'npm'), paths.join('\n'));
};

function release(args: string[], env: Record<string, string> = {}) {
  const { status, stdout, stderr } = spawnSync('bash', ['scripts/release.sh', ...args], {
    cwd: work,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(work, 'bin')}:${process.env['PATH'] ?? ''}`,
      STATE: state,
      TODAY: '2026.12.26',
      GITHUB_REPOSITORY: 'owner/name',
      GITHUB_SHA: git('rev-parse', 'HEAD'),
      ...env,
    },
  });
  return { status, out: stdout.trim(), error: stderr };
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'trickstarr-release-'));
  state = join(work, 'state');
  for (const directory of ['bin', 'scripts', 'state/images']) {
    mkdirSync(join(work, directory), { recursive: true });
  }
  for (const [name, text] of Object.entries(PROGRAMS)) {
    writeFileSync(join(work, 'bin', name), `#!/bin/bash\n${text}\n`);
    chmodSync(join(work, 'bin', name), 0o755);
  }
  writeFileSync(
    join(work, 'scripts/release.sh'),
    readFileSync(join(repository, 'scripts/release.sh')),
  );
  for (const [name, version] of [
    ['sdk', '1.2.0'],
    ['provider-testing', '1.3.0'],
  ] as const) {
    mkdirSync(join(work, 'packages', name), { recursive: true });
    writeFileSync(join(work, 'packages', name, 'package.json'), JSON.stringify({ version }));
  }
  writeFileSync(join(work, 'Dockerfile'), `FROM x\nARG SOURCE_SET=${'b'.repeat(64)}\nRUN true\n`);
  npmHas();
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.org');
  git('config', 'commit.gpgsign', 'false');
  commit('first');
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('version', () => {
  const next = (tags: string[], env = {}) => {
    for (const tag of tags) git('tag', tag);
    commit('next');
    return release(['version'], env).out;
  };

  it('is the UTC date, and then a number', () => {
    expect(next([])).toBe('2026.12.26');
    expect(next(['2026.12.26'])).toBe('2026.12.26.1');
    expect(next(['2026.12.26.1'])).toBe('2026.12.26.2');
  });

  it('counts, and does not sort by letters', () => {
    expect(next(['2026.12.26', '2026.12.26.9', '2026.12.26.10'])).toBe('2026.12.26.11');
  });

  it('starts again on the next day', () => {
    expect(next(['2026.12.26', '2026.12.26.1'], { TODAY: '2026.12.27' })).toBe('2026.12.27');
  });

  it('ignores tags that are no versions', () => {
    expect(next(['v1.0.0', '2026.12.26-rc', '2026.12.26.01', '2026.12.260'])).toBe('2026.12.26');
  });

  it('stays the same for a commit that has one, also on another day', () => {
    git('tag', '2026.12.26.3');
    expect(release(['version'], { TODAY: '2026.12.28' }).out).toBe('2026.12.26.3');
  });
});

describe('image', () => {
  const VERSION = '2026.12.26';
  const upload = (env = {}) => release(['image', 'image.tar'], { VERSION, ...env });

  it('reserves the version before anybody can get the image', () => {
    const { status, out } = upload();
    expect(status).toBe(0);
    expect(out).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(log()).toEqual([`tag ${VERSION}`, `push ${VERSION}`]);
  });

  it('is not uploaded again by another attempt', () => {
    const { out } = upload();
    expect(upload()).toMatchObject({ status: 0, out });
    expect(log()).toEqual([`tag ${VERSION}`, `push ${VERSION}`]);
  });

  it('is uploaded by the next attempt if the first one ended before that', () => {
    expect(upload({ REGISTRY_ERROR: 'connection reset' }).status).not.toBe(0);
    expect(log()).toEqual([`tag ${VERSION}`]);
    expect(upload().status).toBe(0);
    expect(log()).toEqual([`tag ${VERSION}`, `push ${VERSION}`]);
  });

  it('never takes the version of another commit', () => {
    git('tag', VERSION);
    commit('second');
    const { status, error } = upload();
    expect(status).not.toBe(0);
    expect(error).toContain('Run all jobs again');
    expect(log()).toEqual([]);
  });

  it('never replaces an image of another commit', () => {
    writeFileSync(join(state, 'images', VERSION), 'somebody else');
    expect(upload().status).not.toBe(0);
    expect(log()).toEqual([`tag ${VERSION}`]);
  });

  it('does not take a refusal of the registry for a free version', () => {
    const { status, error } = upload({ REGISTRY_ERROR: 'unauthorized' });
    expect(status).not.toBe(0);
    expect(error).toContain('unauthorized');
  });
});

describe('finish', () => {
  const DIGEST = `sha256:${'a'.repeat(64)}`;
  const finish = (VERSION: string, env = {}) => release(['finish'], { VERSION, DIGEST, ...env });

  it('moves latest and creates the release, once', () => {
    git('tag', '2026.12.26');
    expect(finish('2026.12.26').status).toBe(0);
    const [push, created = '', ...rest] = log();
    expect(push).toBe('push latest');
    expect(created).toContain('--verify-tag');
    expect(created).toContain('--generate-notes');
    expect(created).toContain('--latest=true');
    expect(created).toContain(`ghcr.io/jfxdev/trickstarr:2026.12.26@${DIGEST}`);
    const sources = `https://github.com/owner/name/releases/tag/sources-${'b'.repeat(64)}`;
    expect(rest.join('\n')).toContain(`[Download its source code](${sources})`);
    // There is no version before the first one.
    expect(created).not.toContain('--notes-start-tag');

    expect(finish('2026.12.26').status).toBe(0);
    expect(log().filter((line) => line.startsWith('release '))).toHaveLength(1);
  });

  it('takes the notes from the version before, and not from a release of source code', () => {
    git('tag', '2026.12.26.9');
    commit('second');
    git('tag', '2026.12.26.10');
    git('tag', `sources-${'c'.repeat(64)}`);
    commit('third');
    git('tag', '2026.12.27');
    expect(finish('2026.12.27').status).toBe(0);
    expect(log().join('\n')).toContain('--notes-start-tag 2026.12.26.10 ');
  });

  it('leaves latest where it is if a later commit was released', () => {
    const older = git('rev-parse', 'HEAD');
    commit('second');
    git('tag', '2026.12.26');
    git('tag', '2026.12.26.1', older);
    expect(finish('2026.12.26.1', { GITHUB_SHA: older }).status).toBe(0);
    expect(log()).not.toContain('push latest');
    expect(log().join('\n')).toContain('--latest=false');
  });
});

describe('npm', () => {
  const SDK = '@trickstarr%2fsdk';
  const TOOLKIT = '@trickstarr%2fprovider-testing';
  const publish = (env = {}) => release(['npm', 'out'], env);
  const published = () => log().map((line) => /trickstarr-(.+)\.tgz/.exec(line)?.[1]);

  it('publishes both, the SDK first', () => {
    npmHas(SDK, TOOLKIT);
    expect(publish().status).toBe(0);
    expect(published()).toEqual(['sdk-1.2.0', 'provider-testing-1.3.0']);
    expect(log()[0]).toMatch(/--provenance --access public ?$/);
  });

  it('publishes only a version that npm does not have', () => {
    npmHas(SDK, `${SDK}/1.2.0`, TOOLKIT, `${TOOLKIT}/1.2.0`);
    expect(publish().status).toBe(0);
    expect(published()).toEqual(['provider-testing-1.3.0']);
  });

  it('does not publish the toolkit without its SDK', () => {
    npmHas(SDK, TOOLKIT);
    expect(publish({ NPM_FAILS: 'yes' }).status).not.toBe(0);
    expect(published()).toEqual(['sdk-1.2.0']);
  });

  it('says so if npm does not know the packages, and is no failure', () => {
    const { status, out } = publish();
    expect(status).toBe(0);
    expect(out).toContain('::warning::npm does not know @trickstarr/sdk yet');
    expect(log()).toEqual([]);
  });

  it('does not publish the toolkit if npm knows only that, and not the SDK', () => {
    npmHas(TOOLKIT);
    expect(publish().status).toBe(0);
    expect(log()).toEqual([]);
  });

  it('keeps a version for trying out away from latest', () => {
    npmHas(SDK, `${SDK}/1.2.0`, TOOLKIT);
    const manifest = join(work, 'packages/provider-testing/package.json');
    writeFileSync(manifest, JSON.stringify({ version: '2.0.0-beta.1' }));
    expect(publish().status).toBe(0);
    expect(log()).toEqual([expect.stringMatching(/2\.0\.0-beta\.1\.tgz .+ --tag next$/)]);
  });

  it('publishes nothing if npm gives another answer', () => {
    expect(publish({ NPM_STATUS: '503' }).status).not.toBe(0);
    expect(log()).toEqual([]);
  });
});

it('asks for the label that the image has', () => {
  for (const file of ['scripts/release.sh', 'Dockerfile']) {
    expect(readFileSync(join(repository, file), 'utf8')).toContain(REVISION);
  }
});
