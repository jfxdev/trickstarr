import { describe, expect, it } from 'vitest';
import { requireMagnet } from '../../src/application/gardarr/magnet.js';
import { NOT_SENDABLE, WANTED } from './refused.js';

describe('what may be sent to Gardarr', () => {
  it('is a magnet link for the torrent that was shown, written anew', () => {
    const { uri, infoHash } = requireMagnet(
      `magnet:?dn=Paper+Reel&xt=urn:btih:${WANTED.toUpperCase()}&custom=1&xs=https%3A%2F%2Fa.example`,
      WANTED,
    );
    expect(infoHash).toBe(WANTED);
    expect(uri).toMatch(new RegExp(`^magnet:\\?xt=urn:btih:${WANTED}&dn=Paper`));
    expect(uri).not.toMatch(/custom|a\.example/);
  });

  it('can have a v2 hash beside the one of v1', () => {
    const v2 = 'c'.repeat(64);
    const magnet = `magnet:?xt=urn:btih:${WANTED}&xt=urn:btmh:1220${v2}`;
    expect(requireMagnet(magnet, WANTED).infoHashes).toEqual({ v1: WANTED, v2 });
  });

  it.each(NOT_SENDABLE)('is not %s', (_name, value, reason) => {
    expect(() => requireMagnet(value, WANTED)).toThrow(expect.objectContaining({ reason }));
  });

  it('is never repeated in the refusal', () => {
    for (const [, value] of NOT_SENDABLE) {
      if (typeof value !== 'string' || value.length < 4) continue;
      expect(() => requireMagnet(value, WANTED)).not.toThrow(value);
    }
  });
});
