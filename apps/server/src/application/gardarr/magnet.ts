import { GardarrError } from '../../domain/gardarr.js';
import type { InfoHashes } from '../artifacts/info-hashes.js';
import { readMagnet } from '../artifacts/magnet.js';
import { ArtifactProblem } from '../artifacts/problem.js';

export interface SendableMagnet {
  /** Written anew by this server. */
  readonly uri: string;
  readonly infoHash: string;
  readonly infoHashes: InfoHashes;
}

/**
 * What qBittorrent may call the torrent. It is said to use the beginning of the v2 hash for a torrent that has both, so
 * that is looked for, too.
 */
export const namesOf = ({ v1, v2 }: InfoHashes): readonly string[] =>
  [v1, v2?.slice(0, 40)].filter((name) => name !== null && name !== undefined);

/**
 * The only way for a magnet link to Gardarr. Whatever a provider has returned is untrusted: an address, a path, torrent
 * metadata, several links or a link to something else end here. Gardarr itself takes any text and answers as if it were
 * overloaded.
 * @param expected info hash of v1 that the operator has seen.
 */
export function requireMagnet(value: unknown, expected: string): SendableMagnet {
  if (typeof value !== 'string') {
    throw new GardarrError('ARTIFACT_NOT_MAGNET', 'Only a magnet link can be sent');
  }
  let magnet: ReturnType<typeof readMagnet>;
  try {
    magnet = readMagnet(value);
  } catch (error) {
    if (!(error instanceof ArtifactProblem)) throw error;
    throw new GardarrError('ARTIFACT_NOT_MAGNET', 'Only a valid magnet link can be sent');
  }
  const { uri, infoHashes } = magnet;
  if (infoHashes.v1 === null) {
    throw new GardarrError(
      'MAGNET_UNSUPPORTED',
      'The magnet link has no v1 info hash, by which Gardarr could be asked about it',
    );
  }
  if (infoHashes.v1 !== expected) {
    throw new GardarrError('ARTIFACT_CHANGED', 'The source leads to another torrent now');
  }
  return Object.freeze({ uri, infoHash: infoHashes.v1, infoHashes });
}
