import { brotliDecompressSync } from 'zlib';
import { contentFinding } from '../image';
import { pushedData, readScript, ScriptToken } from '../script';
import { MediaDetector, MediaFinding, MAX_CONTENT_BYTES } from '../types';
import { jpegEnd } from './serialized-images';

const ORD = Buffer.from('ord');

interface BareJpegPart {
  input: number;
  bytes: Buffer;
  finding: MediaFinding;
}

/** Some bare inscriptions split one JPEG across consecutive reveal inputs. */
function recoverBareJpegs(parts: BareJpegPart[]): void {
  let group: BareJpegPart[] = [];
  let size = 0;
  const finish = () => {
    if (!group.length) { return; }
    const bytes = Buffer.concat(group.map(part => part.bytes), size);
    const end = jpegEnd(bytes, 0);
    if (end) {
      const finding = group[0].finding;
      const image = contentFinding(bytes.subarray(0, end));
      finding.content = image.content;
      finding.tags.push(...image.tags);
    }
    group = [];
    size = 0;
  };

  for (const part of parts) {
    const start = part.bytes[0] === 0xff && part.bytes[1] === 0xd8 && part.bytes[2] === 0xff;
    const previous = group[group.length - 1];
    if (start || (previous && part.input !== previous.input + 1) || size + part.bytes.length > MAX_CONTENT_BYTES) { finish(); }
    if ((!start && !group.length) || part.bytes.length > MAX_CONTENT_BYTES) { continue; }
    group.push(part);
    size += part.bytes.length;
  }
  finish();
}

function barePush(token: ScriptToken): Buffer | undefined {
  return token === 79 ? Buffer.from([0x81]) : pushedData(token);
}

/** A bare envelope drops every item it pushes, including the protocol marker. */
function bareEnvelopeEnd(tokens: ScriptToken[], start: number, pushEnd: number): number | undefined {
  let depth = pushEnd - start;
  for (let i = pushEnd; i < tokens.length; i++) {
    if (tokens[i] === 117) { depth--; } // OP_DROP
    else if (tokens[i] === 109) { depth -= 2; } // OP_2DROP
    else { break; }
    if (depth === 0) { return i; }
    if (depth < 0) { break; }
  }
}

export const ordinalsDetector: MediaDetector = {
  id: 'ordinals',
  detect({ fields }) {
    const findings: MediaFinding[] = [];
    const jpegParts: BareJpegPart[] = [];
    for (const field of fields) {
      if (field.bytes.indexOf('ord') < 0) { continue; }
      const witness = /^vin\.(\d+)\.witness\.\d+$/.exec(field.path);
      if (!witness) { continue; }
      const tokens = readScript(field.bytes);
      let pushEnd = 0;
      let dropBudget = tokens.length;
      for (let i = 0; i < tokens.length - 3; i++) {
        const token = tokens[i];
        const bare = Buffer.isBuffer(token) && token.equals(ORD);
        if (!bare && (pushedData(tokens[i])?.length !== 0 || tokens[i + 1] !== 99 || !pushedData(tokens[i + 2])?.equals(ORD))) { continue; }
        if (bare) {
          pushEnd = Math.max(pushEnd, i + 1);
          while (pushEnd < tokens.length && barePush(tokens[pushEnd])) { pushEnd++; }
          if (pushEnd - i > dropBudget) { continue; }
          // Bound work for overlapping candidates with repeated protocol markers.
          dropBudget -= pushEnd - i;
        }
        const readPush = bare ? barePush : pushedData;
        const limit = bare ? pushEnd : tokens.length;
        let cursor = i + (bare ? 1 : 3);
        let mime = '';
        let encoding = '';
        while (cursor + 1 < limit && readPush(tokens[cursor])?.length) {
          const tag = readPush(tokens[cursor++]);
          const value = readPush(tokens[cursor++]);
          if (!value) { break; }
          if (tag?.equals(Buffer.from([1]))) { mime = value.toString(); }
          if (tag?.equals(Buffer.from([9]))) { encoding = value.toString(); }
        }
        const body: Buffer[] = [];
        const hasBody = cursor < limit && readPush(tokens[cursor])?.length === 0;
        if (hasBody) {
          cursor++;
          while (cursor < limit) {
            const chunk = bare ? barePush(tokens[cursor]) : tokens[cursor];
            if (!Buffer.isBuffer(chunk)) { break; }
            body.push(chunk);
            cursor++;
          }
        }
        // Metadata-only envelopes are valid when their fields are complete.
        if (bare && (cursor !== pushEnd || pushEnd === i + 1)) { continue; }
        const end = bare ? bareEnvelopeEnd(tokens, i, pushEnd) : tokens[cursor] === 104 ? cursor : undefined;
        if (end === undefined) { continue; }
        let content = Buffer.concat(body);
        try {
          if (encoding === 'br') { content = brotliDecompressSync(content, { maxOutputLength: MAX_CONTENT_BYTES }); }
          else if (encoding) { content = Buffer.alloc(0); }
        } catch { content = Buffer.alloc(0); }
        const bareJpeg = bare && !encoding && mime === 'image/jpeg' && content.length > 0;
        const finding = contentFinding(bareJpeg ? Buffer.alloc(0) : content, 'ordinals', mime);
        if (bareJpeg) { jpegParts.push({ input: Number(witness[1]), bytes: content, finding }); }
        if (bare) { finding.tags.push('ordinals-bare-envelope'); }
        if ((bare || finding.image) && !finding.tags.includes('spam')) { finding.tags.push('spam'); }
        findings.push(finding);
        i = end;
      }
    }
    recoverBareJpegs(jpegParts);
    return findings;
  },
};
