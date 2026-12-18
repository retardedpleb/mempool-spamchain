import TxView from './tx-view';
import { InterpolatedAttribute } from './sprite-types';

interface Preview {
  image?: HTMLImageElement;
  thumbnail?: HTMLCanvasElement;
  loading: boolean;
  attempts: number;
  retryAt?: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

const MAX_THUMBNAIL_SIZE = 256;
const MAX_PREVIEWS = 128;

/** A bounded thumbnail layer shared by projected and mined block graphs. */
export class TransactionImages {
  private previews = new Map<string, Preview>();
  private active = 0;
  private destroyed = false;
  private spamPlaceholder?: HTMLCanvasElement;

  constructor(private imageUrl: (txid: string) => string, private redraw: () => void) {}

  draw(canvas: HTMLCanvasElement, transactions: TxView[], now: number): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) { return; }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const visible = transactions.filter(tx => tx.media && tx.sprite &&
      (tx.media.image || tx.media.tags.includes('spam') || tx.media.protocols.includes('bpub'))).map(tx => {
        const attributes = { ...tx.sprite.attributes, ...tx.sprite.tempAttributes };
        return { tx, x: interpolate(attributes.x, now), y: interpolate(attributes.y, now),
          size: interpolate(attributes.s, now), alpha: interpolate(attributes.a, now) };
      }).filter(item => item.size >= 6 * window.devicePixelRatio && item.alpha > 0 &&
        item.x < canvas.width && item.x + item.size > 0 && item.y < canvas.height && item.y + item.size > 0);

    // Prefer large visible tiles. Never allocate an image per transaction in a block.
    const requested = new Set(visible.filter(item => item.tx.media.preview)
      .sort((a, b) => b.size - a.size).slice(0, MAX_PREVIEWS).map(item => this.imageUrl(item.tx.txid)));
    for (const [url, entry] of this.previews) {
      if (!requested.has(url)) { this.release(entry); this.previews.delete(url); }
    }

    for (const { tx, x, y, size, alpha } of visible) {
      const url = this.imageUrl(tx.txid);
      const entry = this.previews.get(url);
      if (requested.has(url) && this.active < 4 && (!entry ||
        (!entry.loading && entry.retryAt && entry.retryAt <= Date.now()))) {
        this.load(url, (entry?.attempts || 0) + 1);
      }
      const thumbnail = this.previews.get(url)?.thumbnail;
      const inset = Math.min(2 * window.devicePixelRatio, size / 8);
      const left = x + inset;
      const top = canvas.height - y - size + inset;
      const width = size - inset * 2;
      ctx.save();
      ctx.globalAlpha = alpha;
      if (thumbnail) {
        ctx.drawImage(thumbnail, left, top, width, width);
      } else if (tx.media.tags.includes('spam')) {
        this.spamPlaceholder ??= createSpamPlaceholder();
        ctx.drawImage(this.spamPlaceholder, left, top, width, width);
      } else {
        ctx.fillStyle = '#243449';
        ctx.fillRect(left, top, width, width);
        ctx.strokeStyle = '#aec4d9';
        ctx.lineWidth = Math.max(1, width / 30);
        // Image silhouette remains useful on tiny tiles and unsupported formats.
        ctx.beginPath();
        ctx.moveTo(left + width * .15, top + width * .65);
        ctx.lineTo(left + width * .4, top + width * .3);
        ctx.lineTo(left + width * .6, top + width * .55);
        ctx.lineTo(left + width * .75, top + width * .4);
        ctx.lineTo(left + width * .9, top + width * .65);
        ctx.stroke();
        if (width >= 28 * window.devicePixelRatio) {
          const filePart = tx.media.multipart?.role === 'part';
          const label = filePart ? 'BPUB' : (tx.media.mime?.split('/')[1] || tx.media.protocols[0] || 'image').replace('+xml', '').toUpperCase();
          ctx.font = `${Math.min(12 * window.devicePixelRatio, width / 5)}px sans-serif`;
          ctx.textAlign = 'center';
          ctx.fillStyle = '#ffffff';
          ctx.fillText(label, left + width / 2, top + width * (filePart ? .76 : .88), width * .9);
          if (filePart) {
            ctx.font = `${Math.min(11 * window.devicePixelRatio, width / 7)}px sans-serif`;
            ctx.fillText('File part', left + width / 2, top + width * .93, width * .9);
          }
        }
      }
      if (tx.hover || tx.highlight) {
        ctx.strokeStyle = tx.hover ? '#1bd8f4' : '#ce80ff';
        ctx.lineWidth = 2 * window.devicePixelRatio;
        ctx.strokeRect(left, top, width, width);
      }
      ctx.restore();
    }
  }

  private load(url: string, attempts = 1): void {
    const image = new Image();
    const previous = this.previews.get(url);
    if (previous?.retryTimer) { clearTimeout(previous.retryTimer); }
    const entry: Preview = { image, loading: true, attempts };
    this.previews.set(url, entry);
    this.active++;
    image.decoding = 'async';
    image.referrerPolicy = 'no-referrer';
    const finish = (retry = false): void => {
      if (entry.loading) { this.active--; entry.loading = false; }
      image.onload = image.onerror = null;
      entry.image = undefined;
      // A busy conversion queue returns 503. Retry visible previews without
      // requiring a page reload, but stop after three attempts on bad images.
      if (retry && attempts < 3 && !this.destroyed) {
        const delay = attempts * 12000;
        entry.retryAt = Date.now() + delay;
        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = undefined;
          if (!this.destroyed) { this.redraw(); }
        }, delay);
      }
      if (!this.destroyed) { this.redraw(); }
    };
    image.onload = () => {
      try {
        // SVGs can have zero dimensions. Reject those and oversized decoded
        // images, retaining only small raster thumbnails for both formats.
        if (image.naturalWidth > 0 && image.naturalHeight > 0 && image.naturalWidth * image.naturalHeight <= 32 * 1024 * 1024) {
          const cropSize = Math.min(image.naturalWidth, image.naturalHeight);
          const thumbnailSize = Math.min(cropSize, MAX_THUMBNAIL_SIZE);
          const thumbnail = document.createElement('canvas');
          thumbnail.width = thumbnail.height = thumbnailSize;
          const context = thumbnail.getContext('2d');
          if (context) {
            context.imageSmoothingQuality = 'high';
            context.drawImage(image, (image.naturalWidth - cropSize) / 2, (image.naturalHeight - cropSize) / 2,
              cropSize, cropSize, 0, 0, thumbnailSize, thumbnailSize);
            entry.thumbnail = thumbnail;
          }
        }
      } catch { /* Keep the placeholder if the browser cannot rasterize this image. */ }
      finally { finish(); }
    };
    image.onerror = () => finish(true);
    image.src = url;
  }

  private release(entry: Preview): void {
    if (entry.retryTimer) { clearTimeout(entry.retryTimer); }
    if (entry.image) {
      entry.image.onload = entry.image.onerror = null;
      entry.image.src = '';
    }
    if (entry.loading) { this.active--; entry.loading = false; }
  }

  destroy(): void {
    this.destroyed = true;
    this.previews.forEach(entry => this.release(entry));
    this.previews.clear();
  }
}

/** Draw once and reuse on every spam tile, independently of installed emoji fonts. */
function createSpamPlaceholder(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = MAX_THUMBNAIL_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) { return canvas; }
  ctx.scale(canvas.width / 128, canvas.height / 128);
  ctx.fillStyle = '#243449';
  ctx.fillRect(0, 0, 128, 128);

  const brown = ctx.createLinearGradient(0, 10, 0, 120);
  brown.addColorStop(0, '#c88a51');
  brown.addColorStop(1, '#814521');
  ctx.fillStyle = brown;
  ctx.strokeStyle = '#60341e';
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  const silhouette = new Path2D('M 19 117 C 2 117 2 97 19 91 C 8 80 20 66 36 63 C 25 50 38 38 52 36 C 67 33 74 23 67 10 C 91 14 99 35 90 47 C 108 50 114 66 103 77 C 120 81 126 98 114 105 C 123 112 113 120 101 120 Z');
  ctx.fill(silhouette);
  ctx.stroke(silhouette);

  // Large eyes and a white smile remain legible when the tile is scaled down.
  ctx.fillStyle = '#fff';
  for (const x of [46, 82]) {
    ctx.beginPath();
    ctx.ellipse(x, 74, 13, 16, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = '#30251f';
  for (const x of [48, 80]) {
    ctx.beginPath();
    ctx.arc(x, 77, 6, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = '#fff';
  ctx.fill(new Path2D('M 44 97 Q 64 104 84 97 C 81 118 47 118 44 97 Z'));
  return canvas;
}

/** Match the WebGL shader, including transition delay and easing. */
export function interpolate(attribute: InterpolatedAttribute, now: number): number {
  const progress = Math.max(0, Math.min(1, (now - attribute.t) * attribute.v));
  const squared = progress * progress;
  const delta = squared / (squared + (1 - progress) * (1 - progress));
  return attribute.a + (attribute.b - attribute.a) * delta;
}
