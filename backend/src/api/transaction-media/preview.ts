import { execFile, ExecFileException } from 'child_process';
import { createHash } from 'crypto';
import { MAX_CONTENT_BYTES } from './types';

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 128;
const MAX_JOBS = 8;
const CONCURRENCY = 2;
type Decode = (content: Buffer) => Promise<Buffer>;

export function jxlDecoderError(error: ExecFileException, stderr: Buffer): Error {
  // Keep the native failure reason, without allowing multiline/control-byte
  // payloads or unbounded decoder output into the API log.
  const detail = stderr.toString('utf8').slice(0, 1024).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim();
  return new Error(`JXL decoder failed (code=${error.code ?? 'unknown'}, signal=${error.signal ?? 'none'}, killed=${!!error.killed})${detail ? `: ${detail}` : ''}`);
}

/** stdin/stdout only: transaction data never becomes a path or shell command. */
export function decodeJxl(content: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/local/bin/spamchain-jxl-preview', [], {
      encoding: 'buffer', maxBuffer: MAX_OUTPUT_BYTES, timeout: 15000, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => error ? reject(jxlDecoderError(error, stderr)) : resolve(stdout));
    // An invalid file may make the decoder exit before all input is written.
    // execFile's callback reports the failure; EPIPE must not crash the API.
    child.stdin?.on('error', () => {});
    child.stdin?.end(content);
  });
}

/** Deduplicate concurrent requests; bound queued inputs, processes and PNG cache. */
export class JxlPreviews {
  private active = 0;
  private waiting: (() => void)[] = [];
  private pending = new Map<string, Promise<Buffer>>();
  private cache = new Map<string, { bytes?: Buffer; failedUntil?: number; failure?: string }>();
  private cacheBytes = 0;

  constructor(private decode: Decode = decodeJxl) {}

  async get(content: Buffer): Promise<Buffer> {
    if (!content.length || content.length > MAX_CONTENT_BYTES) { throw new Error('Invalid JXL input size'); }
    const key = createHash('sha256').update(content).digest('hex');
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      if (cached.bytes) { return cached.bytes; }
      if ((cached.failedUntil || 0) > Date.now()) { throw new Error(`JXL preview temporarily unavailable: ${cached.failure}`); }
      this.cache.delete(key);
    }
    const pending = this.pending.get(key);
    if (pending) { return pending; }
    if (this.pending.size >= MAX_JOBS) { throw new Error('JXL preview queue is full'); }
    const job = this.convert(content).then(bytes => {
      this.cache.set(key, { bytes });
      this.cacheBytes += bytes.length;
      return bytes;
    }, error => {
      this.cache.set(key, { failedUntil: Date.now() + 10000, failure: String(error.message || error).slice(0, 1200) });
      throw error;
    }).finally(() => {
      this.pending.delete(key);
      while (this.cache.size > MAX_CACHE_ENTRIES || this.cacheBytes > MAX_CACHE_BYTES) {
        const oldest = this.cache.keys().next().value!;
        this.cacheBytes -= this.cache.get(oldest)?.bytes?.length || 0;
        this.cache.delete(oldest);
      }
    });
    this.pending.set(key, job);
    return job;
  }

  private async convert(content: Buffer): Promise<Buffer> {
    if (this.active >= CONCURRENCY) {
      await new Promise<void>(resolve => this.waiting.push(resolve));
    } else {
      this.active++;
    }
    try {
      const png = await this.decode(content);
      if (png.length < 33 || png.length > MAX_OUTPUT_BYTES ||
          png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
          png.toString('ascii', 12, 16) !== 'IHDR' ||
          png.readUInt32BE(16) < 1 || png.readUInt32BE(16) > 512 ||
          png.readUInt32BE(20) < 1 || png.readUInt32BE(20) > 512) {
        throw new Error('JXL decoder returned an invalid thumbnail');
      }
      return png;
    } finally {
      const next = this.waiting.shift();
      if (next) { next(); } else { this.active--; }
    }
  }
}

const jxlPreviews = new JxlPreviews();
export async function getImagePreview(content: Buffer, mime: string): Promise<{ content: Buffer; mime: string }> {
  return mime === 'image/jxl'
    ? { content: await jxlPreviews.get(content), mime: 'image/png' }
    : { content, mime };
}
