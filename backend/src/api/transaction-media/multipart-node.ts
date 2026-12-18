import bitcoinClient from '../bitcoin/bitcoin-client';
import { BpubMultipart, manifestIndex } from './multipart';
import { recoverBpub } from './detectors/bpub';
import { BPUB_MANIFEST, bpubMime, parseBpubManifest } from './multipart-format';

const scannedBlocks = new Set<string>();
const scannedPending = new Set<string>();
function observe(tx: any): void {
  const decoded = recoverBpub(tx);
  if (!decoded || bpubMime(decoded.metadata) !== BPUB_MANIFEST) { return; }
  try { manifestIndex.observe(tx.txid, parseBpubManifest(decoded.content)); } catch { /* Invalid manifest. */ }
}

// Normal block/mempool classification also populates this index. On a cold
// cache, inspect a bounded recent window once per minute, shared by all callers.
async function discover(): Promise<void> {
  const tip = await bitcoinClient.getBlockCount();
  for (let height = tip; height >= Math.max(0, tip - 7); height--) {
    const hash = await bitcoinClient.getBlockHash(height);
    if (scannedBlocks.has(hash)) { continue; }
    const block = await bitcoinClient.getBlock(hash, 2);
    let count = 0;
    for (const tx of block.tx) {
      observe(tx);
      if (++count % 32 === 0) { await new Promise<void>(resolve => setImmediate(resolve)); }
    }
    scannedBlocks.add(hash);
    while (scannedBlocks.size > 64) { scannedBlocks.delete(scannedBlocks.values().next().value!); }
  }
  const pending = await bitcoinClient.getRawMempool(true) as Record<string, { time: number }>;
  const ids = Object.keys(pending).filter(id => !scannedPending.has(id))
    .sort((a, b) => pending[b].time - pending[a].time).slice(0, 64);
  for (const id of ids) {
    try { observe(await bitcoinClient.getRawTransaction(id, true)); scannedPending.add(id); } catch { /* Evicted/mined/pruned. */ }
  }
  while (scannedPending.size > 1024) { scannedPending.delete(scannedPending.values().next().value!); }
}

export const bpubMultipart = new BpubMultipart(id => bitcoinClient.getRawTransaction(id, true), manifestIndex, discover);
