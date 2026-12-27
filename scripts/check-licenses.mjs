// Fails when a production dependency has a license nobody has reviewed. See docs/licensing.md.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const REVIEWED = new Set([
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MIT',
  'MPL-2.0',
]);

const list = (...options) =>
  JSON.parse(
    execFileSync('pnpm', [...options, 'licenses', 'list', '--prod', '--json'], {
      encoding: 'utf8',
    }),
  );
const found = list();
const names = (license) => found[license].map((entry) => entry.name).join(', ');
const licenses = Object.keys(found).sort();
if (licenses.length === 0) throw new Error('pnpm listed no licenses');

const unknown = licenses.filter((license) => !REVIEWED.has(license));
for (const license of unknown) console.error(`Not reviewed: ${license} (${names(license)})`);

// These are in the image. npm has only their compiled files, so whoever gets it has to be told where the source is.
const page = readFileSync(new URL('../docs/licensing.md', import.meta.url), 'utf8');
const untold = (list('--filter', '@trickstarr/server')['MPL-2.0'] ?? [])
  .flatMap(({ name, versions }) => versions.map((version) => `${name}@${version}`))
  .filter((entry) => !page.includes(`\`${entry}\``));
for (const entry of untold) console.error(`docs/licensing.md has no source code of ${entry}`);

if (unknown.length + untold.length > 0) process.exit(1);
console.log(`Licenses: ok (${licenses.join(', ')})`);
