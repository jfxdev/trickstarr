import { describe, expect, it } from 'vitest';
import {
  createFrameReader,
  encodeFrame,
  type Frame,
} from '../../src/infrastructure/plugin-process/frames.js';

const MAX = 1000;
const frameOf = (json: string, declared = json.length, total = declared): Buffer => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(total, 0);
  header.writeUInt32BE(declared, 4);
  return Buffer.concat([header, Buffer.from(json)]);
};

function reader(max = MAX) {
  const frames: Frame[] = [];
  const read = createFrameReader(max, (frame) => frames.push(frame));
  return { frames, read };
}

describe('frames', () => {
  const messages: [object, Uint8Array | undefined][] = [
    [{ type: 'a', text: 'ação' }, undefined],
    [{ type: 'b' }, new Uint8Array([0, 255, 123, 10])],
    [{}, new Uint8Array(0)],
  ];
  const stream = Buffer.concat(messages.map(([message, bytes]) => encodeFrame(message, bytes)));

  it.each([1, 3, 7, 11, stream.length])('arrive whole in pieces of %i bytes', (size) => {
    const { frames, read } = reader();
    for (let at = 0; at < stream.length; at += size) read(stream.subarray(at, at + size));
    expect(frames).toEqual(
      messages.map(([message, bytes]) => ({ message, bytes: bytes ?? new Uint8Array(0) })),
    );
  });

  it('do not keep the memory of what they arrived in', () => {
    const { frames, read } = reader();
    read(stream);
    expect(frames[1]?.bytes.buffer.byteLength).toBe(4);
  });

  it.each([
    ['is longer than allowed', Buffer.from([255, 255, 255, 255, 0, 0, 0, 1])],
    ['has more JSON than content', frameOf('{}', 3, 2)],
    ['is not JSON', frameOf('{secret')],
    ['is empty', frameOf('')],
  ])('are refused if one %s, without quoting it', (_name, bytes) => {
    const { frames, read } = reader();
    expect(() => {
      read(bytes);
    }).toThrow(expect.objectContaining({ name: 'FrameError' }) as Error);
    expect(() => {
      reader().read(bytes);
    }).not.toThrow('secret');
    expect(frames).toEqual([]);
  });

  it('may be as long as allowed, and not a byte longer', () => {
    const exact = JSON.stringify('x'.repeat(MAX - 2));
    const { frames, read } = reader();
    read(frameOf(exact));
    expect(frames).toHaveLength(1);
    // Refused from the header alone.
    expect(() => {
      read(frameOf(`${exact} `).subarray(0, 8));
    }).toThrow('length');
  });
});
