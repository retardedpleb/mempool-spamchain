import { BpubManifest, MultipartMedia } from './multipart-format';
/** Small metadata only: safe to include in block summaries and WebSocket messages. */
export interface TransactionMedia {
  classificationVersion?: number;
  tags: string[];
  protocols: string[];
  image: boolean;
  preview: boolean;
  mime?: string;
  /** Original image bytes occur uninterrupted in serialized transaction data. */
  contiguous?: boolean;
  multipart?: MultipartMedia;
}

export interface MediaField {
  path: string;
  bytes: Buffer;
  script: boolean;
}

export interface MediaContext {
  fields: readonly MediaField[];
  serialized?: Buffer;
}

export interface MediaFinding {
  multipart?: MultipartMedia;
  manifest?: BpubManifest;
  tags: string[];
  protocol?: string;
  image?: boolean;
  mime?: string;
  content?: Buffer;
}

/** Detectors are pure, bounded, synchronous and never fetch external resources. */
export interface MediaDetector {
  id: string;
  detect(context: MediaContext): MediaFinding[];
}

export const MAX_CONTENT_BYTES = 8 * 1024 * 1024;
export const MAX_SCAN_BYTES = 16 * 1024 * 1024;
