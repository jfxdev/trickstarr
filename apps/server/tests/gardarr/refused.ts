import { hash } from '../support/gardarr.js';

export const WANTED = hash('wanted');
const MAGNET = `magnet:?xt=urn:btih:${WANTED}`;

/** Everything that a source could hand over instead of the magnet link that was shown, and why it is refused. */
export const NOT_SENDABLE: readonly (readonly [name: string, value: unknown, reason: string])[] = [
  ['nothing', undefined, 'ARTIFACT_NOT_MAGNET'],
  ['null', null, 'ARTIFACT_NOT_MAGNET'],
  ['an empty text', '', 'ARTIFACT_NOT_MAGNET'],
  ['a blank text', '  ', 'ARTIFACT_NOT_MAGNET'],
  ['an http address', 'http://files.example/reel', 'ARTIFACT_NOT_MAGNET'],
  ['an https address', `https://files.example/?xt=urn:btih:${WANTED}`, 'ARTIFACT_NOT_MAGNET'],
  ['the address of a torrent file', 'https://files.example/reel.torrent', 'ARTIFACT_NOT_MAGNET'],
  ['a path', '/data/reel.torrent', 'ARTIFACT_NOT_MAGNET'],
  ['a file address', 'file:///data/reel.torrent', 'ARTIFACT_NOT_MAGNET'],
  ['the bytes of a torrent file', new Uint8Array([100, 101]), 'ARTIFACT_NOT_MAGNET'],
  ['the text of a torrent file', 'd4:infod4:name4:reelee', 'ARTIFACT_NOT_MAGNET'],
  ['a bare hash', WANTED, 'ARTIFACT_NOT_MAGNET'],
  ['a list with a magnet link', [MAGNET], 'ARTIFACT_NOT_MAGNET'],
  ['an object with a magnet link', { uri: MAGNET }, 'ARTIFACT_NOT_MAGNET'],
  ['two magnet links in lines', `${MAGNET}\n${MAGNET}`, 'ARTIFACT_NOT_MAGNET'],
  ['two magnet links with a space', `${MAGNET} ${MAGNET}`, 'ARTIFACT_NOT_MAGNET'],
  ['two magnet links in one', `${MAGNET}${MAGNET}`, 'ARTIFACT_NOT_MAGNET'],
  ['two torrents', `${MAGNET}&xt=urn:btih:${hash('other')}`, 'ARTIFACT_NOT_MAGNET'],
  ['a magnet link after something else', `x${MAGNET}`, 'ARTIFACT_NOT_MAGNET'],
  ['a magnet link without a hash', 'magnet:?dn=reel', 'ARTIFACT_NOT_MAGNET'],
  ['a magnet link with a broken hash', 'magnet:?xt=urn:btih:nope', 'ARTIFACT_NOT_MAGNET'],
  [
    'a magnet link of another network',
    'magnet:?xt=urn:ed2k:31D6CFE0D16AE931B73C59D7E0C089C0',
    'ARTIFACT_NOT_MAGNET',
  ],
  [
    'a magnet link with v2 alone',
    `magnet:?xt=urn:btmh:1220${'c'.repeat(64)}`,
    'MAGNET_UNSUPPORTED',
  ],
  ['a magnet link to another torrent', `magnet:?xt=urn:btih:${hash('other')}`, 'ARTIFACT_CHANGED'],
];
