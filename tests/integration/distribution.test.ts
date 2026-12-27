import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(join(repository, path), 'utf8');
const workflows = readdirSync(join(repository, '.github/workflows')).map(
  (name) => [name, read(`.github/workflows/${name}`)] as const,
);

describe('workflows', () => {
  it.each(workflows)('%s pins every action to a commit', (_name, text) => {
    const uses = [...text.matchAll(/^ +(?:- )?uses: (.+)/gm)].map(([, reference]) => reference);
    expect(uses.length).toBeGreaterThan(0);
    for (const reference of uses) {
      expect(reference).toMatch(/^(\.\/\.github\/|[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$)/);
    }
  });

  it.each(workflows)('%s grants nothing beyond reading by default', (name, text) => {
    expect(text).toMatch(/^permissions:( \{\}|\n {2}contents: read\n(?! {2}\w))/m);
    expect(text).not.toContain('pull_request_target');
    const granted = [...text.matchAll(/^ {6}([\w-]+): write\b/gm)].map(([, scope]) => scope);
    expect(text.match(/: write\b/g) ?? []).toHaveLength(granted.length);
    if (name !== 'release.yml') expect(granted).toEqual([]);
  });

  it.each(workflows)('%s never puts foreign text into a script', (_name, text) => {
    for (const [, script] of text.matchAll(/^ +(?:- )?run: (.+(?:\n {10,}.*)*)/gm)) {
      expect(script).not.toContain('${{');
    }
  });

  const jobs = new Map(
    read('.github/workflows/release.yml')
      .split(/^ {2}(?=[\w-]+:$)/m)
      .map((job) => [job.split(':')[0] ?? '', job] as const),
  );
  const needs = (job: string) => {
    const [, list = ''] = /^ {4}needs:([^]+?)\n {4}\w/m.exec(jobs.get(job) ?? '') ?? [];
    return (list.match(/[\w-]+/g) ?? []).sort();
  };

  it('the image is published after every check, and the packages after theirs', () => {
    const publishing = ['publish-image', 'publish-packages'];
    const names = [...jobs.keys()];
    const checks = names.slice(names.indexOf('quality')).filter((job) => !publishing.includes(job));
    expect(needs('publish-image')).toEqual([...checks].sort());
    // A failing image does not hold back the packages, nor the other way round.
    expect(needs('publish-packages')).toEqual(['packages', 'quality']);
    for (const job of checks.filter((name) => name !== 'acceptance')) {
      expect(jobs.get(job)).not.toMatch(/^ {4}if:|continue-on-error/m);
    }
  });

  it('the required check of the acceptance fails if one of its parts does not succeed', () => {
    const job = jobs.get('acceptance') ?? '';
    expect(needs('acceptance')).toEqual(['acceptance-groups', 'image-content']);
    // Skipped, it would count as passed.
    expect(job).toMatch(/^ {4}if: always\(\)$/m);
    expect(job).toContain(`test "$RESULTS" = 'success success'`);
    for (const part of needs('acceptance')) expect(job).toContain(`needs.${part}.result`);
  });

  it('every group of the acceptance runs, once', () => {
    const groups = [...(jobs.get('acceptance-groups') ?? '').matchAll(/^ +groups: (.+)$/gm)];
    const files = readdirSync(join(repository, 'tests/acceptance/groups'));
    expect(groups.flatMap(([, names = '']) => names.split(' ')).sort()).toEqual(
      files.map((file) => file.replace('.mjs', '')).sort(),
    );
  });

  it('only main publishes, what was tested, and with nothing built or installed there', () => {
    for (const [name, job] of jobs) {
      const publishes = name.startsWith('publish-');
      expect(job.includes('environment: release')).toBe(publishes);
      expect(/^ {6}[\w-]+: write/m.test(job)).toBe(publishes);
      if (!publishes) continue;
      expect(job).toContain("github.ref == 'refs/heads/main'");
      expect(job).toContain('actions/download-artifact@');
      expect(job).not.toMatch(/pnpm|npm install|container-build|docker build /);
    }
  });

  it('a release builds one image, and is never cancelled by the next one', () => {
    const text = read('.github/workflows/release.yml');
    expect(text.match(/container-build\.sh/g)).toHaveLength(1);
    expect(text).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  });

  it('every image needs published source code, and no workflow transfers it', () => {
    expect(jobs.get('image-content')).toContain('run: scripts/source-set.sh check\n');
    for (const [, text] of workflows) {
      expect(text).not.toMatch(/fetch-sources|source-set\.sh publish/);
    }
  });

  // The rules of the branch main ask for these. Another name would hold up every pull request.
  it('the required checks keep their names', () => {
    for (const name of [
      'Quality (Node ${{ matrix.node }})',
      'Web UI (WebKit)',
      'Image (amd64)',
      'Acceptance (amd64)',
      'Packages, licenses and advisories',
    ]) {
      expect(read('.github/workflows/release.yml')).toContain(`    name: ${name}\n`);
    }
  });
});

describe('container image', () => {
  const dockerfile = read('Dockerfile');

  it('pins every base image and download by digest', () => {
    const stages = [...dockerfile.matchAll(/^FROM \S+ AS (\S+)$/gm)].map(([, name]) => name);
    const bases = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map(([, base]) => base ?? '');
    const external = bases.filter((base) => /[:/]/.test(base));
    expect(external.length).toBe(2);
    for (const base of external) expect(base).toMatch(/@sha256:[0-9a-f]{64}$/);
    for (const base of bases.filter((name) => !external.includes(name) && !name.includes('$'))) {
      expect(['scratch', ...stages]).toContain(base);
    }
    expect(dockerfile).not.toMatch(/^ADD (?!--checksum=sha256:[0-9a-f]{64} )/m);
  });

  it('says which release it is, in its labels and to the server', () => {
    expect(dockerfile).toContain('org.opencontainers.image.version="$VERSION"');
    expect(dockerfile).toContain('org.opencontainers.image.revision="$REVISION"');
    expect(dockerfile).toContain('> /app/apps/server/build.json');
    // Nobody maintains a version of the application by hand.
    for (const path of ['package.json', 'apps/server/package.json', 'apps/web/package.json']) {
      expect(JSON.parse(read(path))).toMatchObject({ version: '0.0.0', private: true });
    }
  });

  it("has Debian's own Chromium, in one exact version from a dated archive, and no other browser", () => {
    expect(dockerfile).toMatch(/^ARG DEBIAN_SNAPSHOT=\d{8}T\d{6}Z$/m);
    expect(dockerfile).toMatch(/^ARG CHROMIUM_VERSION=\d+\.\d+\.\d+\.\d+-\d+~deb13u\d+$/m);
    expect(dockerfile).toContain('"chromium-headless-shell=$CHROMIUM_VERSION"');
    // Whether Google's build may be passed on is not settled. See docs/licensing.md.
    expect(dockerfile).not.toMatch(/chrome-for-testing|playwright.* install/);
  });

  it('says how to get the source code of what is in it', () => {
    expect(dockerfile).toMatch(/^COPY LICENSE docs\/licensing\.md \/licenses\/$/m);
    // The build fails if this is not the digest of the list of what is in the image.
    expect(dockerfile).toMatch(/^ARG SOURCE_SET=[0-9a-f]{64}$/m);
    expect(dockerfile).toContain('test "$actual" = "$SOURCE_SET"');
    expect(dockerfile).toContain('/releases/tag/sources-$SOURCE_SET"');
    const page = read('docs/licensing.md');
    expect(page).toContain('Written offer');
    expect(page).toContain('scripts/fetch-sources.sh');
    // From here the build of the image takes the MPL packages.
    const archives = /\]\(https:\/\/github\.com\/[^/)]+\/[^/)]+\/archive\/[0-9a-f]{40}\.tar\.gz\)/g;
    expect(page.match(archives)).toHaveLength(3);
    // The notes of every release link to this heading.
    expect(page).toMatch(/^### Get the source code$/m);
    expect(read('scripts/release.sh')).toContain('docs/licensing.md#get-the-source-code');
  });

  it('never weakens the sandbox', () => {
    const compose = read('docker/compose.yaml');
    for (const text of [dockerfile, compose]) {
      expect(text).not.toMatch(/--no-sandbox|docker\.sock|privileged: true|cap_add/);
    }
    expect(compose).toContain('cap_drop: [ALL]');
    expect(compose).toMatch(/^ +- seccomp=seccomp\.json$/m);
    expect(dockerfile).toMatch(/^USER 10001:10001$/m);
  });

  it('adds only the sandbox rules to the default seccomp profile', () => {
    const { syscalls, ...rest } = JSON.parse(read('docker/seccomp.json')) as {
      syscalls: { names: string[]; args?: unknown; comment?: string }[];
    };
    const added = syscalls.filter((rule) => rule.comment?.startsWith('Trickstarr:'));
    const original = syscalls.filter((rule) => !added.includes(rule));

    // seccomp/default.json of github.com/moby/profiles at seccomp/v0.3.0, without white space.
    const digest = createHash('sha256').update(JSON.stringify({ ...rest, syscalls: original }));
    expect(digest.digest('hex')).toBe(
      '3e30a4b18c1cab37399d130ba2abfbaa15827f1db45c451253314c635f57907d',
    );
    expect(added.map(({ names, args }) => ({ names, args }))).toEqual([
      {
        names: ['clone', 'unshare'],
        // CLONE_NEWNS, CLONE_NEWCGROUP, CLONE_NEWUTS and CLONE_NEWIPC must all be absent.
        args: [{ index: 0, value: 0x0e020000, op: 'SCMP_CMP_MASKED_EQ' }],
      },
      { names: ['chroot'], args: undefined },
    ]);
  });
});
