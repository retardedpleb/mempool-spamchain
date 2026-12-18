import { inflateSync } from 'zlib';
import { contentFinding } from '../image';
import { MAX_CONTENT_BYTES, MediaDetector, MediaFinding } from '../types';

const STAMP = Buffer.from('stamp:');
const ACME = Buffer.from('ACME');
// Compressed ACME payload in BLAKE2b block 963236 (tx 6f5d0847…).
const ACME_V1_ZLIB = Buffer.from('01001400', 'hex');
const PROGRAM_SIZE = 32;
const LENGTH_SIZE = 2;

/** OLGA and ACME frame the payload across consecutive v0 P2WSH outputs. */
export const olgaDetector: MediaDetector = {
  id: 'olga',
  detect({ fields }) {
    const outputs: { index: number; program: Buffer }[] = [];
    for (const field of fields) {
      const script = field.bytes;
      if (script.length !== 34 || script[0] !== 0 || script[1] !== PROGRAM_SIZE) { continue; }
      const output = /^vout\.(\d+)\.scriptpubkey$/.exec(field.path);
      if (output) { outputs.push({ index: Number(output[1]), program: script.subarray(2) }); }
    }

    const findings: MediaFinding[] = [];
    let runEnd = 0;
    let inflateBudget = MAX_CONTENT_BYTES;
    for (let i = 0; i < outputs.length; i++) {
      const first = outputs[i];
      const marker = first.program.subarray(LENGTH_SIZE);
      const olga = marker.subarray(0, STAMP.length).equals(STAMP);
      if (!olga && !marker.subarray(0, ACME.length).equals(ACME)) { continue; }
      const tagSize = olga ? STAMP.length : ACME.length;
      const length = first.program.readUInt16BE();
      if (length <= tagSize) { continue; }
      const frameSize = LENGTH_SIZE + length;
      const count = Math.ceil(frameSize / PROGRAM_SIZE);

      runEnd = Math.max(runEnd, i + 1);
      while (runEnd < outputs.length && outputs[runEnd].index === outputs[runEnd - 1].index + 1) { runEnd++; }
      if (i + count > runEnd) { continue; }
      const last = outputs[i + count - 1].program;
      const used = frameSize - (count - 1) * PROGRAM_SIZE;
      if (last.subarray(used).some(byte => byte !== 0)) { continue; }

      const frame = Buffer.concat(outputs.slice(i, i + count).map(output => output.program), frameSize);
      i += count - 1;
      let content = frame.subarray(LENGTH_SIZE + tagSize);
      if (!olga && content.subarray(0, ACME_V1_ZLIB.length).equals(ACME_V1_ZLIB)) {
        if (!inflateBudget) { continue; }
        try {
          content = inflateSync(content.subarray(ACME_V1_ZLIB.length), { maxOutputLength: inflateBudget });
          inflateBudget -= content.length;
        } catch {
          // A corrupt stream can fail after expanding up to the full budget.
          inflateBudget = 0;
          continue;
        }
      }
      const finding = contentFinding(content, olga ? 'olga' : 'acme');
      if (!finding.tags.includes('spam')) { finding.tags.push('spam'); }
      findings.push(finding);
    }
    return findings;
  },
};
