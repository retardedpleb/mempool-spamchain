import { contentFinding, imageReferences } from '../image';
import { readScript } from '../script';
import { MediaDetector, MediaFinding } from '../types';
import { jpegEnd } from './serialized-images';

/** Fallback for unknown protocols: references are hints, never proof of an embedded file. */
export const genericDetector: MediaDetector = {
  id: 'image-signatures',
  detect({ fields }) {
    const findings: MediaFinding[] = [];
    for (const field of fields) {
      const candidates = [field.bytes];
      // Strong file signatures may appear after a protocol header or inside an
      // otherwise unknown payload. The browser validates any candidate preview.
      for (const signature of ['89504e470d0a1a0a', 'ffd8ff', '474946383761', '474946383961', '0000000c4a584c200d0a870a']) {
        const offset = field.bytes.indexOf(Buffer.from(signature, 'hex'));
        if (offset > 0) { candidates.push(field.bytes.subarray(offset)); }
      }
      if (field.script) {
        const pushes = readScript(field.bytes).filter(Buffer.isBuffer) as Buffer[];
        candidates.push(...pushes);
        if (pushes.length > 1) { candidates.push(Buffer.concat(pushes)); }
      }
      for (const bytes of candidates) {
        const text = bytes.toString('utf8');
        const references = imageReferences(text);
        const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        const end = jpeg ? jpegEnd(bytes, 0) : undefined;
        const finding = jpeg
          ? contentFinding(bytes.subarray(0, end ?? 0), undefined, 'image/jpeg')
          : contentFinding(bytes);
        finding.tags.push(...references);
        if (references.length) { finding.tags.push('image-reference'); finding.image = true; finding.mime ||= references[0]; }
        if (/\bbpub\b/i.test(text)) { finding.tags.push('bpub-reference'); }
        if (/\bstamp:/i.test(text)) { finding.tags.push('stamps-reference'); }
        // Historical prevout data does not prove this transaction embeds that image.
        if (field.path.includes('.prevout.')) { finding.content = undefined; finding.tags = finding.tags.filter(tag => tag !== 'spam' && tag !== 'image'); finding.tags.push('image-reference'); }
        if (finding.tags.length) { findings.push(finding); }
      }
    }
    return findings;
  },
};
