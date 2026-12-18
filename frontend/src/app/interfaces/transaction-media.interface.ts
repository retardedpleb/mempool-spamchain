/** Small metadata only: safe to include in block summaries and WebSocket messages. */
export interface TransactionMedia {
  tags: string[];
  protocols: string[];
  image: boolean;
  preview: boolean;
  mime?: string;
  contiguous?: boolean;
  multipart?: {
    role: 'part' | 'manifest';
    status: 'manifest-required' | 'available' | 'ready' | 'unavailable' | 'invalid' | 'too-large' | 'unsupported';
    manifestTxid?: string;
    partCount?: number;
    size?: number;
    filename?: string;
  };
}

export interface BlockMediaStats {
  spamCount: number;
  totalTx: number;
  spamSize?: number;
  totalTxSize?: number;
}
