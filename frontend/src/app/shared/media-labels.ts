import { TransactionMedia } from '@interfaces/transaction-media.interface';

/** User-facing classification, separate from the detectors' raw evidence tags. */
export function mediaLabels(media: TransactionMedia | null | undefined): string[] {
  if (!media) { return []; }
  const labels: string[] = [];
  if (media.tags.includes('spam')) { labels.push('Spam'); }

  // Prefer the carrier protocol over a secondary embedded-image detector.
  const protocol = media.protocols.find(p => ['ordinals', 'bpub', 'olga', 'acme', 'stamps'].includes(p)) || media.protocols[0];
  if (protocol) {
    const names: Record<string, string> = {
      ordinals: 'Ordinals', bpub: 'BPUB', olga: 'OLGA', acme: 'ACME', stamps: 'Stamps',
      'op-return-image': 'OP_RETURN', 'data-uri': 'Data URI',
    };
    labels.push(names[protocol] || protocol);
  }

  // mime describes the selected verified preview. MIME strings in raw tags can
  // merely be filename/text references and must not become additional formats.
  if (media.preview && media.mime?.startsWith('image/')) {
    labels.push(media.mime.slice(6).replace(/^x-/, '').replace(/\+xml$/, '').toUpperCase());
  } else if (media.tags.includes('image')) {
    labels.push('Image');
  } else if (media.image) {
    labels.push('Image reference');
  }
  if (media.multipart) { labels.push(media.multipart.role === 'part' ? 'File part' : 'Multipart file'); }
  if (media.multipart?.status === 'ready' && media.mime?.startsWith('video/')) { labels.push(media.mime.slice(6).toUpperCase()); }
  if (media.tags.includes('contiguous')) { labels.push('Contiguous'); }
  return labels;
}
