import { BPUB_PART, BPUB_MANIFEST, bpubMime, parseBpubManifest, BpubPreviewLimitError } from '../multipart-format';
import { createHash } from 'crypto';
import { inflateRawSync, inflateSync } from 'zlib';
import { contentFinding } from '../image';
import { readScript } from '../script';
import { MediaDetector, MediaField, MAX_CONTENT_BYTES } from '../types';

const sha256 = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest();
const xor = (bytes: Buffer): Buffer => Buffer.from(bytes.map((byte, i) => byte ^ [0x53, 0x6a, 0x19, 0xa1][i % 4]));
const padv3Suffix = Buffer.from([174, 81, 135]); // OP_CHECKMULTISIG OP_1 OP_EQUAL

export function decodeBpub(stream: Buffer): { content: Buffer; metadata: string; version: string } | undefined {
  if (stream.length < 8) { return; }
  if (stream.subarray(0, 5).equals(Buffer.from('4250554201', 'hex'))) {
    const end = 8 + stream.readUIntBE(5, 3);
    if (end > stream.length) { return; }
    const fields = new Map<number, Buffer>();
    for (let i = 8; i < end;) {
      if (i + 2 > end) { return; }
      const type = stream[i++];
      const length = stream[i++];
      if (i + length > end) { return; }
      fields.set(type, stream.subarray(i, i + length));
      i += length;
    }
    if (fields.get(1)?.length !== 8 || fields.get(2)?.length !== 32) { return; }
    const size = Number(fields.get(1)!.readBigUInt64BE());
    if (size > MAX_CONTENT_BYTES || end + size > stream.length) { return; }
    let content = stream.subarray(end, end + size);
    if (!sha256(content).equals(fields.get(2)!)) { return; }
    // Legacy compression has no flag. Only attempt zlib with a valid zlib header.
    if (content.length > 2 && content[0] === 0x78 && ((content[0] << 8) + content[1]) % 31 === 0) {
      try { content = inflateSync(content, { maxOutputLength: MAX_CONTENT_BYTES }); } catch { /* plain content */ }
    }
    return { content, metadata: `${fields.get(3)?.toString() || ''} ${fields.get(5)?.toString() || ''}`, version: '3.5' };
  }
  if (stream.length < 48 || ![4, 5].includes(stream[4]) || (stream[5] & ~3)) { return; }
  const end = 4 + stream.readUInt32BE(0);
  const size = Number(stream.readBigUInt64BE(6));
  const metaEnd = 48 + stream.readUInt16BE(46);
  if (end > stream.length || end < metaEnd || size > MAX_CONTENT_BYTES) { return; }
  let metadata = '';
  if (metaEnd > 48) {
    metadata = inflateRawSync(xor(stream.subarray(48, metaEnd)), { maxOutputLength: 65536 }).toString('utf8');
    const parsed = JSON.parse(metadata);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return; }
  }
  let content = xor(stream.subarray(metaEnd, end));
  if (stream[5] & 1) { content = inflateRawSync(content, { maxOutputLength: MAX_CONTENT_BYTES }); }
  if (content.length !== size || !sha256(content).equals(stream.subarray(14, 46))) { return; }
  return { content, metadata, version: String(stream[4]) };
}

/** Decode only current transaction witness scripts; no prevouts or network calls. */
export function recoverBpub(transaction: { vin?: any[] }): ReturnType<typeof decodeBpub> {
  const fields: MediaField[] = [];
  let total = 0;
  for (const [i, input] of (transaction.vin || []).entries()) {
    for (const [j, hex] of (input.witness || input.txinwitness || []).entries()) {
      if (typeof hex !== 'string' || hex.length % 2 || !/^[a-f0-9]*$/i.test(hex)) { continue; }
      total += hex.length / 2;
      if (total > MAX_CONTENT_BYTES * 2) { return; }
      fields.push({ path: `vin.${i}.witness.${j}`, script: true, bytes: Buffer.from(hex, 'hex') });
    }
  }
  return decodeBpubFields(fields);
}

function decodeBpubFields(fields: readonly MediaField[]): ReturnType<typeof decodeBpub> {
  const chunks: Buffer[] = [];
  let control: Buffer | undefined;
  for (const field of fields) {
    const bytes = field.bytes;
    if (bytes[0] !== 81 || !/^vin\.\d+\.witness\.\d+$/.test(field.path)) { continue; }
    // BPUB v5 padv3 appends OP_1 OP_EQUAL to OP_CHECKMULTISIG.
    const script = bytes.subarray(-padv3Suffix.length).equals(padv3Suffix) ? bytes.subarray(0, -2) : bytes;
    if (script[script.length - 1] !== 174) { continue; }
    const tokens = readScript(script);
    if (tokens[0] !== 81 || tokens[tokens.length - 1] !== 174) { continue; }
    const keys = tokens.slice(1, -2);
    if (keys.length < 2 || keys.length > 15 || tokens[tokens.length - 2] !== 80 + keys.length ||
      !keys.every(key => Buffer.isBuffer(key) && key.length === 33 && (key[0] === 2 || key[0] === 3))) { continue; }
    const owner = keys[keys.length - 1] as Buffer;
    if (control && !control.equals(owner)) { return undefined; }
    control = owner;
    chunks.push(...(keys.slice(0, -1) as Buffer[]).map(key => key.subarray(1, 32)));
  }
  if (!chunks.length) { return undefined; }
  try { return decodeBpub(Buffer.concat(chunks)); } catch { return; }
}

export const bpubDetector: MediaDetector = {
  id: 'bpub',
  detect({ fields }) {
    const decoded = decodeBpubFields(fields);
    if (!decoded) { return []; }
    const finding = contentFinding(decoded.content, 'bpub', decoded.metadata);
    finding.tags.push(`bpub-v${decoded.version}`, 'spam');
    const mime = bpubMime(decoded.metadata);
    if (mime === BPUB_PART || mime === BPUB_MANIFEST) {
      // A part can begin with a file signature but is not a complete image.
      finding.content = undefined;
      finding.image = false;
      finding.mime = undefined;
      finding.tags = ['bpub', `bpub-v${decoded.version}`, 'spam', 'multipart'];
      finding.multipart = { role: mime === BPUB_PART ? 'part' : 'manifest', status: 'manifest-required' };
      if (mime === BPUB_MANIFEST) {
        try {
          const manifest = parseBpubManifest(decoded.content);
          finding.manifest = manifest;
          finding.mime = manifest.mime;
          finding.image = manifest.mime.startsWith('image/');
          finding.multipart = { role: 'manifest', status: 'available', partCount: manifest.parts.length,
            size: manifest.size, filename: manifest.filename };
        } catch (error) { finding.multipart.status = error instanceof BpubPreviewLimitError ? 'too-large' : 'invalid'; }
      }
    }
    return [finding];
  },
};
