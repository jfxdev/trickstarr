// Downloads the pinned filter lists and keeps only what matches its digest. The lists carry their
// own licenses, which is why they are not part of this repository.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ATTEMPTS = 5;
const directory = new URL('../apps/server/assets/filters/', import.meta.url);
const { lists } = JSON.parse(readFileSync(new URL('filters.lock.json', directory), 'utf8'));
mkdirSync(new URL('vendor/', directory), { recursive: true });

/** Tries again when the server or the connection fails, and not when the answer is final, such as a 404. */
async function download(name, url) {
  for (let attempt = 1; ; attempt += 1) {
    let problem;
    let final = false;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      problem = `answered ${response.status}`;
      final = response.status < 500 && response.status !== 429;
    } catch (error) {
      problem = `failed: ${error.cause?.message ?? error.message}`;
    }
    if (final || attempt === ATTEMPTS) throw new Error(`${name}: ${url} ${problem}`);
    const seconds = 2 ** attempt;
    console.warn(`${name}: ${problem}, trying again in ${seconds} s`);
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
}

for (const { name, url, sha256, license } of lists) {
  const content = await download(name, url);
  const digest = createHash('sha256').update(content).digest('hex');
  if (digest !== sha256) throw new Error(`${name}: expected ${sha256}, got ${digest}`);
  writeFileSync(new URL(`vendor/${name}`, directory), content);
  console.log(`${name}: ${content.length} bytes, ${license}`);
}
console.log(`Written to ${fileURLToPath(new URL('vendor/', directory))}`);
