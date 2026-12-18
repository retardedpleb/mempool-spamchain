import { manifestIndex, knownMultipartSummary } from './multipart';
import { BpubManifest } from './multipart-format';
import { embeddedDetector } from './detectors/embedded';
import { imageMime } from './image';
import { bpubDetector } from './detectors/bpub';
import { ordinalsDetector } from './detectors/ordinals';
import { olgaDetector } from './detectors/olga';
import { genericDetector } from './detectors/generic';
import { serializedImagesDetector } from './detectors/serialized-images';
import { MediaContext, MediaDetector, MediaField, MediaFinding, TransactionMedia, MAX_SCAN_BYTES, MAX_CONTENT_BYTES } from './types';
export { TransactionMedia } from './types';
export { MEDIA_IMAGE_CSP } from './image';

/**
 * Extension point: implement MediaDetector in detectors/<protocol>.ts and add it
 * here, before genericDetector. Use contentFinding() for signatures and MIME
 * validation. Return a protocol only after parsing its structure; use a
 * "*-reference" tag for text-only hints. Set "spam" for a verified data protocol
 * or an embedded image, not for an extension appearing in ordinary text.
 *
 * Detectors receive the full decoded transaction as byte fields with source
 * paths. They must be bounded and must never fetch URLs from transaction data.
 * The registry isolates failures, merges tags, and selects one preview. The
 * summary travels through both block JSON and the optional WebSocket slot 8;
 * the renderer needs no protocol-specific changes.
 *
 * Limitations: hidden funding commitments, cross-transaction multipart files,
 * encrypted Counterparty STAMP packets and recursive/delegated inscriptions
 * cannot be recovered by these single-transaction detectors. SVG previews are
 * static images with scripts/external resources blocked by the image endpoint;
 * JXL previews are converted to PNG by the bounded server-side decoder; other
 * raster formats depend on the browser's decoder.
 */
export const mediaDetectors: readonly MediaDetector[] = [
  serializedImagesDetector, bpubDetector, ordinalsDetector, olgaDetector, embeddedDetector, genericDetector,
];

function contextFor(transaction: object): MediaContext {
  const fields: MediaField[] = [];
  let remaining = MAX_SCAN_BYTES;
  // The root RPC hex is the actual serialized transaction. Nested prevout hex
  // and identifiers must never supply current-transaction image bytes.
  const hex = (transaction as { hex?: unknown }).hex;
  const serialized = typeof hex === 'string' && hex.length > 0 && hex.length <= MAX_SCAN_BYTES * 2 &&
    hex.length % 2 === 0 && /^[0-9a-f]+$/i.test(hex) ? Buffer.from(hex, 'hex') : undefined;
  remaining -= serialized?.length || 0;
  function visit(value: unknown, path: string, depth: number): void {
    if (remaining <= 0 || depth > 12) { return; }
    if (typeof value === 'string') {
      // Scan every decoded field, including script ASM, witnesses and output metadata.
      // Do not scan identifiers as binary image payloads or re-scan our own results.
      if (/(?:^|\.)(?:txid|block_hash|hex)$/.test(path)) { return; }
      const hex = value.length % 2 === 0 && /^(?:[0-9a-f]{2})+$/i.test(value);
      const bytes = Buffer.from(value.slice(0, remaining * (hex ? 2 : 1)), hex ? 'hex' : 'utf8');
      remaining -= bytes.length;
      fields.push({ path, bytes, script: /(?:scriptsig|scriptpubkey|witness\.\d+)$/.test(path) });
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (key !== 'media') { visit(item, path ? `${path}.${key}` : key, depth + 1); }
      }
    }
  }
  visit(transaction, '', 0);
  return { fields, serialized };
}

export function analyzeTransactionMedia(transaction: object, detectors = mediaDetectors): { summary?: TransactionMedia; content?: Buffer; manifest?: BpubManifest } {
  const context = contextFor(transaction);
  const findings: MediaFinding[] = [];
  for (const detector of detectors) {
    try { for (const finding of detector.detect(context)) { findings.push(finding); } } catch { /* A malformed protocol must not break indexing. */ }
  }
  const tags = [...new Set(findings.flatMap(finding => finding.tags))].sort();
  if (!tags.length) { return {}; }
  const multipart = findings.find(finding => finding.multipart);
  const preview = multipart ? undefined : findings.find(finding => finding.content?.length && finding.content.length <= MAX_CONTENT_BYTES &&
    imageMime(finding.content));
  // Check the complete selected file against original serialized/script bytes.
  // Multiple pushes, BPUB reconstruction, base64 and compressed envelopes do
  // not become contiguous merely because the decoded Buffer is contiguous.
  const contiguous = !!preview?.content && (!!context.serialized?.includes(preview.content) ||
    context.fields.some(field => field.script && !field.path.includes('.prevout.') && field.bytes.includes(preview.content!)));
  if (contiguous) { tags.push('contiguous'); tags.sort(); }
  return {
    summary: {
      tags,
      classificationVersion: 3,
      protocols: [...new Set(findings.flatMap(finding => finding.protocol ? [finding.protocol] : []))],
      image: multipart ? !!multipart.image : findings.some(finding => finding.image),
      preview: !!preview,
      ...(multipart ? { multipart: multipart.multipart } : {}),
      contiguous,
      mime: multipart ? multipart.mime : (preview?.content ? imageMime(preview.content) : undefined) || findings.find(finding => finding.mime)?.mime,
    },
    content: preview?.content,
    manifest: multipart?.manifest,
  };
}

// Avoid retaining image bytes for the entire mempool. Immutable transaction objects
// are scanned once; previews are recovered on demand by the media endpoint.
const summaries = new WeakMap<object, TransactionMedia | undefined>();
export function getTransactionMedia(transaction: object, serializedHex?: string): TransactionMedia | undefined {
  if (serializedHex !== undefined || !summaries.has(transaction)) {
    const analysis = analyzeTransactionMedia(serializedHex === undefined ? transaction : { ...transaction, hex: serializedHex });
    const txid = (transaction as { txid?: string }).txid;
    if (analysis.manifest && txid) { manifestIndex.observe(txid, analysis.manifest); }
    summaries.set(transaction, analysis.summary);
  }
  return knownMultipartSummary(summaries.get(transaction), (transaction as { txid?: string }).txid);
}

/** Preserve a raw-RPC classification when a transaction is extended by cloning. */
export function copyTransactionMedia(source: object, target: object): void {
  summaries.set(target, getTransactionMedia(source));
}

/** Count transactions, not bytes, outputs, images or protocol matches. */
export function countMediaSpam(transactions: readonly { media?: TransactionMedia | null }[]): number {
  return transactions.reduce((count, tx) => count + (tx.media?.tags.includes('spam') ? 1 : 0), 0);
}

/** Serialized bytes of whole transactions, including witness, counted once.
 * Missing sizes or classifications make the byte totals unavailable, not zero.
 */
export function getMediaSpamStats(transactions: readonly { size?: number; media?: TransactionMedia | null }[]): {
  spamCount: number; totalTx: number; spamSize?: number; totalTxSize?: number;
} {
  let spamSize = 0;
  let totalTxSize = 0;
  let complete = true;
  for (const tx of transactions) {
    if (tx.media === undefined || !Number.isSafeInteger(tx.size) || tx.size! <= 0) {
      complete = false;
      continue;
    }
    totalTxSize += tx.size!;
    if (tx.media?.tags.includes('spam')) { spamSize += tx.size!; }
  }
  return {
    spamCount: countMediaSpam(transactions), totalTx: transactions.length,
    spamSize: complete ? spamSize : undefined,
    totalTxSize: complete ? totalTxSize : undefined,
  };
}
