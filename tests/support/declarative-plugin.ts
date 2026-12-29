import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tgz } from '../../apps/server/tests/support/archive.js';
import { sha256 } from './plugin-directory.js';
import { sampleManifestInput } from './sample-provider.js';

export function declarativeBundle(
  directory: string,
  id = 'sample',
  version = '1.0.0',
  {
    name = version,
    extra = '',
    allowedHosts = sampleManifestInput.allowedHosts,
    sdk = sampleManifestInput.sdk,
    /** Code that runs with each search, and has `context`. */
    onSearch = '',
  } = {},
) {
  const manifest = JSON.stringify({
    ...sampleManifestInput,
    id,
    version,
    allowedHosts,
    sdk,
    capabilities: {
      transports: ['http'],
      pagination: { mode: 'cursor', maxPageSize: 1 },
      searchFields: [],
    },
  });
  const artifact = `
${extra}
const metadata = { name: ${JSON.stringify(name)}, description: null, bio: null, releaseDate: null, attributes: {} };
export default {
  manifest: ${manifest},
  async search({ cursor }, context) {
    ${onSearch}
    return {
      items: [{
        ref: cursor ?? 'first', category: 'movie', metadata,
        infoHash: null, sizeBytes: null, seeders: null, provenance: {},
      }],
      ...(cursor === null ? { nextCursor: 'second' } : {}),
    };
  },
  resolve() {
    return {
      type: 'magnet', uri: 'magnet:?xt=urn:btih:${'a'.repeat(40)}', category: 'movie', metadata,
      infoHash: null, expiresAt: null, provenance: {},
    };
  },
  health() { return { status: 'healthy', checkedAt: 0 }; },
};`;
  const archive = tgz([
    { name: 'package/manifest.json', content: manifest },
    { name: 'package/plugin.mjs', content: artifact },
  ]);
  const path = `${id}-${version}.tgz`;
  writeFileSync(join(directory, path), archive);
  return {
    archive,
    files: { manifest: Buffer.from(manifest), artifact: Buffer.from(artifact) },
    pin: {
      id,
      version,
      enabled: true,
      trusted: true,
      manifestSha256: sha256(Buffer.from(manifest)),
      artifactSha256: sha256(Buffer.from(artifact)),
      archiveDigest: sha256(archive),
      source: { type: 'local', path },
    },
  };
}
