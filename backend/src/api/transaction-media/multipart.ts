import { createHash } from 'crypto';
import { promisify } from 'util';
import { inflateRaw } from 'zlib';
import { imageMime } from './image';
import { recoverBpub } from './detectors/bpub';
import { BpubManifest, MultipartMedia, BPUB_MANIFEST, BPUB_PART, bpubMime, parseBpubManifest, BpubPreviewLimitError, MAX_MULTIPART_BYTES } from './multipart-format';

const decompress = promisify(inflateRaw);

/** Bounded reverse index. It holds manifests only, never arbitrary file bytes. */
export class ManifestIndex {
  private entries = new Map<string, BpubManifest>();
  observe(txid: string, manifest: BpubManifest): void {
    if (!/^[a-f0-9]{64}$/i.test(txid) || manifest.parts.includes(txid.toLowerCase())) { return; }
    this.entries.set(txid.toLowerCase(), manifest);
    while (this.entries.size > 256) { this.entries.delete(this.entries.keys().next().value!); }
  }
  get(id: string): BpubManifest | undefined { return this.entries.get(id); }
  find(part: string): string | undefined {
    for (const [id, manifest] of this.entries) { if (manifest.parts.includes(part)) { return id; } }
  }
}
export const manifestIndex = new ManifestIndex();

type FetchTransaction = (id: string) => Promise<{ txid?: string; vin?: any[]; confirmations?: number }>;
export interface MultipartResult { multipart: MultipartMedia; content?: Buffer; mime?: string; }
interface Assembled { manifest: BpubManifest; content: Buffer; mime?: string; }

export function playableMime(content: Buffer, declared: string): string | undefined {
  const image = imageMime(content);
  if (image) { return image; }
  if (declared === 'video/mp4' && content.toString('ascii', 4, 8) === 'ftyp' &&
      /isom|iso[2-9]|mp4[12]|avc1|M4V /.test(content.toString('ascii', 8, 64))) { return 'video/mp4'; }
  if (declared === 'video/webm' && content.subarray(0, 4).toString('hex') === '1a45dfa3' &&
      content.subarray(0, 4096).includes(Buffer.from('webm'))) { return 'video/webm'; }
  return undefined;
}

/** Immutable txids key successful cache entries. Missing parts are retried after
 * 15s; all paths bound RAM, job count, RPC fanout and decompressed output. */
export class BpubMultipart {
  private pending = new Map<string, Promise<Assembled>>();
  private cache = new Map<string, { value: Assembled } | { until: number; error: Error }>();
  private cacheBytes = 0;
  private discovery?: Promise<void>;
  private nextDiscovery = 0;

  constructor(private fetch: FetchTransaction, private index = manifestIndex, private discover?: () => Promise<void>) {}

  async resolve(txid: string, transaction: { vin?: any[] }, explicitManifest?: string): Promise<MultipartResult | undefined> {
    const decoded = recoverBpub(transaction);
    if (!decoded) { return; }
    const type = bpubMime(decoded.metadata);
    if (type !== BPUB_PART && type !== BPUB_MANIFEST) { return; }
    const role = type === BPUB_PART ? 'part' : 'manifest';
    let manifestTxid = role === 'manifest' ? txid : explicitManifest || this.index.find(txid);
    if (!manifestTxid && this.discover) {
      if (!this.discovery && Date.now() >= this.nextDiscovery) {
        this.nextDiscovery = Date.now() + 60000;
        this.discovery = this.discover().catch(() => {}).finally(() => { this.discovery = undefined; });
      }
      if (this.discovery) { await this.discovery; }
      manifestTxid = this.index.find(txid);
    }
    if (!manifestTxid) { return { multipart: { role, status: 'manifest-required' } }; }
    if (!/^[a-f0-9]{64}$/i.test(manifestTxid)) { return { multipart: { role, status: 'invalid' } }; }
    manifestTxid = manifestTxid.toLowerCase();
    try {
      const assembled = await this.get(manifestTxid);
      if (role === 'part' && !assembled.manifest.parts.includes(txid)) {
        return { multipart: { role, status: 'invalid', manifestTxid } };
      }
      return { content: assembled.content, mime: assembled.mime, multipart: {
        role, status: assembled.mime ? 'ready' : 'unsupported', manifestTxid,
        partCount: assembled.manifest.parts.length, size: assembled.manifest.size, filename: assembled.manifest.filename,
      } };
    } catch (error) {
      const status = error instanceof BpubPreviewLimitError ? 'too-large'
        : error instanceof InvalidMultipart ? 'invalid' : 'unavailable';
      return { multipart: { role, status, manifestTxid } };
    }
  }

  private async get(id: string): Promise<Assembled> {
    const cached = this.cache.get(id);
    if (cached && 'value' in cached) {
      this.cache.delete(id); this.cache.set(id, cached);
      return cached.value;
    }
    if (cached && cached.until > Date.now()) { throw cached.error; }
    const pending = this.pending.get(id);
    if (pending) { return pending; }
    if (this.pending.size >= 2) { throw new Error('Multipart queue busy'); }
    const job = this.assemble(id).then(value => {
      this.cache.set(id, { value }); this.cacheBytes += value.content.length;
      return value;
    }, error => {
      const cachedError = error instanceof InvalidMultipart || error instanceof BpubPreviewLimitError ? error : new Error('Retry later');
      this.cache.set(id, { until: Date.now() + 15000, error: cachedError });
      throw error;
    }).finally(() => {
      this.pending.delete(id);
      while (this.cache.size > 64 || this.cacheBytes > 32 * 1024 * 1024) {
        const oldest = this.cache.keys().next().value!;
        const entry = this.cache.get(oldest);
        if (entry && 'value' in entry) { this.cacheBytes -= entry.value.content.length; }
        this.cache.delete(oldest);
      }
    });
    this.pending.set(id, job);
    return job;
  }

  private async assemble(id: string): Promise<Assembled> {
    const deadline = Date.now() + 60000;
    const raw = await this.fetch(id);
    if (raw.txid !== id || (raw.confirmations ?? 0) < 0) { throw new InvalidMultipart(); }
    const decoded = recoverBpub(raw);
    if (!decoded || bpubMime(decoded.metadata) !== BPUB_MANIFEST) { throw new InvalidMultipart(); }
    let manifest: BpubManifest;
    try { manifest = parseBpubManifest(decoded.content); } catch (error) {
      if (error instanceof BpubPreviewLimitError) { throw error; }
      throw new InvalidMultipart();
    }
    if (manifest.parts.includes(id)) { throw new InvalidMultipart(); }
    const parts: Buffer[] = [];
    let size = 0;
    for (const partId of manifest.parts) {
      if (Date.now() > deadline) { throw new Error('Assembly timed out'); }
      const partTx = await this.fetch(partId);
      if (partTx.txid !== partId || (partTx.confirmations ?? 0) < 0) { throw new InvalidMultipart(); }
      const part = recoverBpub(partTx);
      if (!part || bpubMime(part.metadata) !== BPUB_PART) { throw new InvalidMultipart(); }
      size += part.content.length;
      if (manifest.compression === 'none' && size > manifest.size) { throw new InvalidMultipart(); }
      if (size > MAX_MULTIPART_BYTES) { throw new BpubPreviewLimitError(); }
      parts.push(part.content);
    }
    let content = Buffer.concat(parts, size);
    if (manifest.compression === 'deflate-raw') {
      try { content = await decompress(content, { maxOutputLength: manifest.size }); } catch { throw new InvalidMultipart(); }
    }
    if (content.length !== manifest.size || createHash('sha256').update(content).digest('hex') !== manifest.sha256) {
      throw new InvalidMultipart();
    }
    this.index.observe(id, manifest);
    return { manifest, content, mime: playableMime(content, manifest.mime) };
  }
}
class InvalidMultipart extends Error { constructor() { super('Invalid multipart file'); } }

export function applyMultipartSummary(base: import('./types').TransactionMedia, result: MultipartResult): import('./types').TransactionMedia {
  const image = !!result.mime?.startsWith('image/');
  return { ...base,
    tags: [...new Set([...base.tags.filter(tag => tag !== 'contiguous' && tag !== 'image' && !tag.startsWith('image/')),
      'multipart', ...(image ? ['image', result.mime!] : [])])].sort(),
    image, preview: image && result.multipart.status === 'ready', mime: result.mime || base.mime,
    contiguous: false, multipart: result.multipart,
  };
}

/** Single byte ranges only; Range responses let native video controls seek. */
export function mediaByteRange(header: string | undefined, length: number): { start: number; end: number } | undefined {
  if (!header) { return; }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) { throw new Error('Invalid range'); }
  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= length || end < start) { throw new Error('Invalid range'); }
  return { start, end };
}


export function knownMultipartSummary(summary: import('./types').TransactionMedia | undefined, txid?: string): import('./types').TransactionMedia | undefined {
  if (!summary?.multipart || !txid) { return summary; }
  const id = summary.multipart.role === 'manifest' ? txid : manifestIndex.find(txid);
  const manifest = id ? manifestIndex.get(id) : undefined;
  if (!manifest) { return summary; }
  // This advertises a candidate preview, just as single-transaction signatures
  // do. The image endpoint always assembles and verifies before serving bytes.
  return { ...summary, image: manifest.mime.startsWith('image/'), preview: manifest.mime.startsWith('image/'),
    mime: manifest.mime, contiguous: false, multipart: { role: summary.multipart.role, status: 'available',
      manifestTxid: id, partCount: manifest.parts.length, size: manifest.size, filename: manifest.filename } };
}
