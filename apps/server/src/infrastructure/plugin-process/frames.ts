/**
 * How messages lie on the socket between the server and the process of a plugin: the length of what follows, the
 * length of its JSON, the JSON, and then the bytes that belong to it, if there are any. See ADR 035.
 */

const HEADER_BYTES = 8;

export interface Frame {
  /** Parsed JSON that nobody has checked yet. */
  readonly message: unknown;
  /** Empty if there are none. */
  readonly bytes: Uint8Array;
}

const NO_BYTES = new Uint8Array(0);

export class FrameError extends Error {
  override readonly name = 'FrameError';
}

export function encodeFrame(message: object, bytes: Uint8Array = NO_BYTES): Buffer {
  const json = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32BE(json.byteLength + bytes.byteLength, 0);
  header.writeUInt32BE(json.byteLength, 4);
  return Buffer.concat([header, json, bytes]);
}

/**
 * Puts frames together from the pieces that arrive. Throws `FrameError` as soon as a length is not allowed, so that
 * nothing is kept for a frame that will be refused.
 */
export function createFrameReader(
  maxBytes: number,
  onFrame: (frame: Frame, size: number) => void,
): (chunk: Buffer) => void {
  let chunks: Buffer[] = [];
  let available = 0;
  let expected: number | undefined;

  const take = (size: number): Buffer => {
    const all = chunks.length === 1 && chunks[0] !== undefined ? chunks[0] : Buffer.concat(chunks);
    const rest = all.subarray(size);
    chunks = rest.byteLength === 0 ? [] : [rest];
    available = rest.byteLength;
    return all.subarray(0, size);
  };

  return (chunk) => {
    chunks.push(chunk);
    available += chunk.byteLength;
    for (;;) {
      if (expected === undefined) {
        if (available < HEADER_BYTES) return;
        const header = take(HEADER_BYTES);
        // Put back, because the second half is needed once the rest is there.
        expected = header.readUInt32BE(0);
        const json = header.readUInt32BE(4);
        if (expected > maxBytes || json > expected) throw new FrameError('the length is not valid');
        chunks.unshift(header.subarray(4));
        available += 4;
      }
      if (available < expected + 4) return;
      const body = take(expected + 4);
      expected = undefined;
      const end = 4 + body.readUInt32BE(0);
      let message: unknown;
      try {
        message = JSON.parse(body.toString('utf8', 4, end));
      } catch {
        // The message of the parser quotes the input.
        throw new FrameError('the content is not JSON');
      }
      // A copy, so that a small block does not keep a large piece in memory.
      onFrame({ message, bytes: new Uint8Array(body.subarray(end)) }, body.byteLength);
    }
  };
}
