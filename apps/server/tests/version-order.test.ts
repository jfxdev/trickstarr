import { isPrerelease, newestFirst } from '@trickstarr/server';
import { describe, expect, it } from 'vitest';

describe('the order of versions', () => {
  // The example of the specification of SemVer, and what is easily compared as text.
  const ORDERED = [
    ...['0.1.9', '0.1.10', '0.2.0', '0.10.0'],
    ...['1.0.0-1', '1.0.0-2', '1.0.0-10', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta'],
    ...['1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-beta-2', '1.0.0-rc.1', '1.0.0'],
    ...['1.0.1', '2.0.0', '10.0.0'],
  ];

  it('is that of SemVer, with the newest first', () => {
    for (const [index, older] of ORDERED.entries()) {
      expect(newestFirst(older, older)).toBe(0);
      for (const newer of ORDERED.slice(index + 1)) {
        expect(newestFirst(newer, older), `${newer} before ${older}`).toBeLessThan(0);
        expect(newestFirst(older, newer), `${older} after ${newer}`).toBeGreaterThan(0);
      }
    }
  });

  it('knows a prerelease', () => {
    expect(['1.0.0', '1.0.0-0', '1.0.0-rc.1'].map(isPrerelease)).toEqual([false, true, true]);
  });
});
