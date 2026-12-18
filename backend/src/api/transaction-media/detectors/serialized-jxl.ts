import { MAX_CONTENT_BYTES } from '../types';

export const JXL_CONTAINER_SIGNATURE = Buffer.from('0000000c4a584c200d0a870a', 'hex');

/** Follow container boxes, as in image_in_hex. Transaction/witness boundaries
 * are not file boundaries: padding boxes can contain the serialization itself.
 * This finds a candidate range; the decoder still validates the whole frame.
 */
export function jxlContainerEnd(bytes: Buffer, start: number): number | undefined {
  let cursor = start;
  let hasCodestream = false;
  while (cursor + 8 <= bytes.length && cursor - start <= MAX_CONTENT_BYTES) {
    let size = bytes.readUInt32BE(cursor);
    const kind = bytes.toString('ascii', cursor + 4, cursor + 8);
    let headerSize = 8;
    if (size === 1) {
      if (cursor + 16 > bytes.length) { break; }
      size = bytes.readUInt32BE(cursor + 8) * 4294967296 + bytes.readUInt32BE(cursor + 12);
      headerSize = 16;
    } else if (size === 0) {
      return (hasCodestream || kind === 'jxlc' || kind === 'jxlp') && bytes.length - start <= MAX_CONTENT_BYTES ? bytes.length : undefined;
    }
    if (!Number.isSafeInteger(size) || size < headerSize || cursor + size > bytes.length) { break; }
    if (cursor + size - start > MAX_CONTENT_BYTES) { return undefined; }
    if (kind === 'jxlc' || kind === 'jxlp') { hasCodestream = true; }
    cursor += size;
  }
  return hasCodestream ? cursor : undefined;
}

