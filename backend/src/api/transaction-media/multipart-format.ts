export const BPUB_PART = 'application/vnd.bpub.part';
export const BPUB_MANIFEST = 'application/vnd.bpub.manifest+json';
export const MAX_MULTIPART_BYTES = 32 * 1024 * 1024;
export const MAX_MULTIPART_PARTS = 128;
export class BpubPreviewLimitError extends Error {
  constructor() { super('BPUB file exceeds preview limits'); }
}
export interface BpubManifest {
  bpub_manifest: 1;
  mime: string;
  filename?: string;
  size: number;
  sha256: string;
  compression: 'none' | 'deflate-raw';
  parts: string[];
}
export interface MultipartMedia {
  role: 'part' | 'manifest';
  status: 'manifest-required' | 'available' | 'ready' | 'unavailable' | 'invalid' | 'too-large' | 'unsupported';
  manifestTxid?: string;
  partCount?: number;
  size?: number;
  filename?: string;
}
export function bpubMime(metadata: string): string | undefined {
  try { const value = JSON.parse(metadata); return typeof value?.mime === 'string' ? value.mime : undefined; } catch { return; }
}
export function parseBpubManifest(bytes: Buffer): BpubManifest {
  if (bytes.length > 65536) { throw new Error('Manifest too large'); }
  const value = JSON.parse(bytes.toString('utf8'));
  if (!value || value.bpub_manifest !== 1 || typeof value.mime !== 'string' || value.mime.length > 128 ||
      !Number.isSafeInteger(value.size) || value.size <= 0 ||
      typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(value.sha256) ||
      !['none', 'deflate-raw'].includes(value.compression) ||
      !Array.isArray(value.parts) || !value.parts.length ||
      (value.filename !== undefined && (typeof value.filename !== 'string' || value.filename.length > 512))) {
    throw new Error('Invalid multipart manifest');
  }
  if (value.size > MAX_MULTIPART_BYTES || value.parts.length > MAX_MULTIPART_PARTS) { throw new BpubPreviewLimitError(); }
  if (!value.parts.every((id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/i.test(id))) {
    throw new Error('Invalid part transaction ID');
  }
  return { bpub_manifest: 1, mime: value.mime.toLowerCase(), filename: value.filename,
    size: value.size, sha256: value.sha256.toLowerCase(), compression: value.compression,
    parts: value.parts.map((id: string) => id.toLowerCase()) };
}
