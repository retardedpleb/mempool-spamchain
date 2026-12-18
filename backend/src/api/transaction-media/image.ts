import { MediaFinding, MAX_CONTENT_BYTES } from './types';

// SVG previews are loaded through Image/canvas, never inserted into the DOM.
// Keep direct navigation sandboxed too; allow artwork styles and embedded images,
// but no scripts, external requests, frames or form submissions.
export const MEDIA_IMAGE_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox";

const formats: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', jxl: 'image/jxl', svg: 'image/svg+xml',
  bmp: 'image/bmp', ico: 'image/x-icon', tif: 'image/tiff', tiff: 'image/tiff',
  heic: 'image/heic', heif: 'image/heif', apng: 'image/apng',
};

export function imageReferences(text: string): string[] {
  const tags = new Set<string>();
  for (const match of text.matchAll(/(?:\bimage\/(?:[a-z0-9.+-]{1,64})|\b(?:jpg|jpeg|png|gif|webp|avif|jxl|svg|bmp|ico|tif|tiff|heic|heif|apng)\b)/gi)) {
    const value = match[0].toLowerCase();
    tags.add(value.startsWith('image/') ? value : formats[value]);
  }
  return [...tags];
}

/** Signature checks are deliberately separate from filename/MIME heuristics. */
export function imageMime(bytes: Buffer): string | undefined {
  const hex = bytes.subarray(0, 16).toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) { return 'image/png'; }
  if (hex.startsWith('ffd8ff')) { return 'image/jpeg'; }
  if (/^474946383[79]61/.test(hex)) { return 'image/gif'; }
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') { return 'image/webp'; }
  if (hex.startsWith('ff0a') || hex.startsWith('0000000c4a584c200d0a870a')) { return 'image/jxl'; }
  if (bytes.subarray(4, 8).toString() === 'ftyp') {
    const brands = bytes.subarray(8, 40).toString('ascii');
    if (/avif|avis/.test(brands)) { return 'image/avif'; }
    if (/heic|heix|hevc|hevx/.test(brands)) { return 'image/heic'; }
    if (/mif1|msf1/.test(brands)) { return 'image/heif'; }
  }
  if (hex.startsWith('424d') && bytes.length >= 26) { return 'image/bmp'; }
  if (hex.startsWith('00000100')) { return 'image/x-icon'; }
  if (hex.startsWith('49492a00') || hex.startsWith('4d4d002a')) { return 'image/tiff'; }
  let xml = bytes.subarray(0, 4096).toString().trimStart();
  // Accept normal XML declarations, comments and a simple SVG doctype before
  // the root. Keep sniffing bounded; HTML containing an SVG is not an image.
  while (true) {
    const preamble = /^(?:<\?xml\s[^?]*\?>|<!--[\s\S]*?-->|<!DOCTYPE\s+svg\s[^>\[]*>)/i.exec(xml);
    if (!preamble) { break; }
    xml = xml.slice(preamble[0].length).trimStart();
  }
  if (/^<svg[\s/>]/i.test(xml)) { return 'image/svg+xml'; }
  return undefined;
}

export function contentFinding(content: Buffer, protocol?: string, metadata = ''): MediaFinding {
  const mime = imageMime(content);
  const references = imageReferences(metadata);
  return {
    protocol,
    tags: [...new Set([...(protocol ? [protocol] : []), ...(mime ? ['spam', 'image', mime] : []),
      ...(references.length ? ['image-reference', ...references] : [])])],
    image: !!mime || references.length > 0,
    mime: mime || references[0],
    content: mime && content.length <= MAX_CONTENT_BYTES ? content : undefined,
  };
}
