import { contentFinding, imageMime } from '../image';
import { MAX_CONTENT_BYTES, MediaDetector, MediaFinding } from '../types';
import { JXL_CONTAINER_SIGNATURE, jxlContainerEnd } from './serialized-jxl';

type End = (bytes: Buffer, start: number) => number | undefined;
const fixedEnd = (b: Buffer, s: number, size: number, minimum: number): number | undefined =>
  size >= minimum && size <= MAX_CONTENT_BYTES && s + size <= b.length ? s + size : undefined;

function pngEnd(b: Buffer, s: number): number | undefined {
  for (let p = s + 8; p + 12 <= b.length;) {
    const length = b.readUInt32BE(p);
    const end = p + 12 + length;
    if (end > b.length) { return; }
    if (b.toString('ascii', p + 4, p + 8) === 'IEND' && length === 0) { return end; }
    p = end;
  }
}

// Skip metadata segments (which can themselves contain JPEG thumbnails) and
// byte-stuffed entropy data, so an embedded thumbnail's EOI does not end the file.
export function jpegEnd(b: Buffer, s: number): number | undefined {
  let p = s + 2;
  let entropy = false;
  while (p < b.length) {
    if (b[p++] !== 0xff) { if (entropy) { continue; } return; }
    while (b[p] === 0xff) { p++; }
    if (p >= b.length) { return; }
    const marker = b[p++];
    if ((marker === 0 && entropy) || (marker >= 0xd0 && marker <= 0xd7)) { continue; }
    if (marker === 0xd9) { return p; }
    if (marker === 0 || marker === 0xd8) { return; }
    if (marker === 1) { continue; }
    if (p + 2 > b.length) { return; }
    const size = b.readUInt16BE(p);
    if (size < 2 || p + size > b.length) { return; }
    p += size;
    entropy = marker === 0xda;
  }
}

function gifEnd(b: Buffer, s: number): number | undefined {
  if (s + 13 > b.length) { return; }
  let p = s + 13 + (b[s + 10] & 0x80 ? 3 * (1 << ((b[s + 10] & 7) + 1)) : 0);
  while (p < b.length) {
    const marker = b[p++];
    if (marker === 0x3b) { return p; }
    if (marker === 0x2c) {
      if (p + 9 > b.length) { return; }
      const packed = b[p + 8];
      p += 9 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
      if (p >= b.length) { return; }
      p++;
    } else if (marker === 0x21) { p++; } else { return; }
    while (p < b.length) {
      const size = b[p++];
      if (!size) { break; }
      p += size;
      if (p > b.length) { return; }
    }
  }
}

function icoEnd(b: Buffer, s: number): number | undefined {
  if (s + 6 > b.length) { return; }
  const count = b.readUInt16LE(s + 4);
  const headerSize = 6 + count * 16;
  if (!count || s + headerSize > b.length) { return; }
  let size = headerSize;
  for (let p = s + 6; p < s + headerSize; p += 16) {
    const length = b.readUInt32LE(p + 8);
    const offset = b.readUInt32LE(p + 12);
    if (!length || offset < headerSize) { return; }
    size = Math.max(size, offset + length);
  }
  return fixedEnd(b, s, size, headerSize);
}

// AVIF/HEIF use sized ISO BMFF boxes. Metadata can hold image data in an idat
// box instead of a top-level mdat. Unknown/truncated trailing bytes are excluded.
function bmffEnd(b: Buffer, s: number): number | undefined {
  let p = s;
  let imageData = false;
  while (p + 8 <= b.length) {
    let size = b.readUInt32BE(p);
    const kind = b.toString('ascii', p + 4, p + 8);
    if (!/^[a-zA-Z0-9 ]{4}$/.test(kind)) { break; }
    let header = 8;
    if (size === 1) {
      if (p + 16 > b.length) { break; }
      size = b.readUInt32BE(p + 8) * 4294967296 + b.readUInt32BE(p + 12);
      header = 16;
    } else if (size === 0) { size = b.length - p; }
    if (!Number.isSafeInteger(size) || size < header || p + size > b.length) { break; }
    if (p === s && (kind !== 'ftyp' || size < 16 || !imageMime(b.subarray(s, s + size)))) { return; }
    if (kind === 'meta' || kind === 'mdat') { imageData = true; }
    p += size;
  }
  return imageData ? p : undefined;
}

function svgEnd(b: Buffer, s: number): number | undefined {
  // latin1 preserves byte offsets. Tokenize quotes, comments and CDATA so a
  // literal "</svg>" there cannot truncate the root; also handle nested SVGs.
  const text = b.toString('latin1', s);
  const tokens = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<[^>"']*(?:"[^"]*"[^>"']*|'[^']*'[^>"']*)*>/g;
  let depth = 0;
  for (const token of text.matchAll(tokens)) {
    if (/^<svg[\s/>]/.test(token[0])) {
      depth++;
      if (/\/\s*>$/.test(token[0])) { depth--; }
    } else if (/^<\/svg\s*>$/.test(token[0])) { depth--; }
    if (depth === 0) { return s + token.index! + token[0].length; }
  }
}

function tiffEnd(b: Buffer): number | undefined {
  if (b.length < 10) { return; }
  const little = b[0] === 0x49;
  const directory = little ? b.readUInt32LE(4) : b.readUInt32BE(4);
  if (directory < 8 || directory + 2 > b.length) { return; }
  const count = little ? b.readUInt16LE(directory) : b.readUInt16BE(directory);
  if (!count || directory + 2 + count * 12 + 4 > b.length) { return; }
  // TIFF has offset-based directories, not a universal file terminator. The
  // browser validates the data; unrelated trailing tx bytes can remain here.
  return b.length;
}

const signatures: { signature: Buffer; offset?: number; end: End }[] = [
  { signature: Buffer.from('89504e470d0a1a0a', 'hex'), end: pngEnd },
  { signature: Buffer.from('ffd8ff', 'hex'), end: jpegEnd },
  { signature: Buffer.from('GIF87a'), end: gifEnd },
  { signature: Buffer.from('GIF89a'), end: gifEnd },
  { signature: Buffer.from('RIFF'), end: (b, s) => b.toString('ascii', s + 8, s + 12) === 'WEBP'
    ? fixedEnd(b, s, b.readUInt32LE(s + 4) + 8, 12) : undefined },
  { signature: Buffer.from('BM'), end: (b, s) => s + 26 <= b.length ? fixedEnd(b, s, b.readUInt32LE(s + 2), 26) : undefined },
  { signature: Buffer.from('00000100', 'hex'), end: icoEnd },
  { signature: JXL_CONTAINER_SIGNATURE, end: jxlContainerEnd },
  { signature: Buffer.from('ftyp'), offset: -4, end: bmffEnd },
  { signature: Buffer.from('<svg'), end: svgEnd },
  // Classic TIFF has no outer file size; retain the remaining bounded bytes.
  { signature: Buffer.from('49492a00', 'hex'), end: tiffEnd },
  { signature: Buffer.from('4d4d002a', 'hex'), end: tiffEnd },
];

export const serializedImagesDetector: MediaDetector = {
  id: 'serialized-images',
  detect({ serialized }) {
    if (!serialized) { return []; }
    const candidates: { start: number; end: number }[] = [];
    for (const format of signatures) {
      let cursor = 0;
      // Per-format limits keep repeated false signatures from starving other
      // formats. Each parser sees at most one bounded image, never the whole tx.
      for (let count = 0; count < 32; count++) {
        const position = serialized.indexOf(format.signature, cursor);
        if (position < 0) { break; }
        cursor = position + format.signature.length;
        const start = position + (format.offset || 0);
        if (start < 0) { continue; }
        if (format.end === tiffEnd && serialized.length - start > MAX_CONTENT_BYTES) { continue; }
        const view = serialized.subarray(start, start + MAX_CONTENT_BYTES);
        const end = format.end(view, 0);
        if (end && end <= view.length) { candidates.push({ start, end: start + end }); }
      }
    }
    candidates.sort((a, b) => a.start - b.start || b.end - a.end);
    const findings: MediaFinding[] = [];
    let coveredUntil = -1;
    for (const candidate of candidates) {
      if (candidate.start < coveredUntil) { continue; }
      const finding = contentFinding(serialized.subarray(candidate.start, candidate.end));
      if (!finding.content) { continue; }
      findings.push(finding);
      coveredUntil = candidate.end;
    }
    return findings;
  },
};
