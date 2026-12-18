import { contentFinding } from '../image';
import { readScript } from '../script';
import { MediaDetector, MediaFinding } from '../types';

/** Open image carriers; encrypted Counterparty STAMP packets need a separate decoder. */
export const embeddedDetector: MediaDetector = {
  id: 'embedded-images',
  detect({ fields }) {
    const findings: MediaFinding[] = [];
    for (const field of fields) {
      if (field.path.includes('.prevout.')) { continue; }
      if (field.bytes[0] !== 106 && !/data:|stamp:/i.test(field.bytes.toString('latin1'))) { continue; }
      const pushes = field.script ? readScript(field.bytes).filter(Buffer.isBuffer) as Buffer[] : [];
      const payload = pushes.length ? Buffer.concat(pushes) : field.bytes;
      if (/^vout\.\d+\.scriptpubkey$/.test(field.path) && field.bytes[0] === 106) {
        const finding = contentFinding(payload, 'op-return-image');
        if (finding.image) { findings.push(finding); }
      }
      const text = payload.toString('utf8');
      for (const match of text.matchAll(/(?:data:(image\/[a-z0-9.+-]+);base64,|\bstamp:)([A-Za-z0-9+/]+={0,2})/gi)) {
        if (match[2].length % 4 !== 0) { continue; }
        const finding = contentFinding(Buffer.from(match[2], 'base64'), match[1] ? 'data-uri' : 'stamps', match[1] || '');
        if (finding.content) { findings.push(finding); }
      }
    }
    return findings;
  },
};
