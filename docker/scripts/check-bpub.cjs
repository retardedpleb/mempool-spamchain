// From docker/: docker-compose exec -T api node - TXID < scripts/check-bpub.cjs
// Read-only RPC diagnostic. Uses the decoder from the running image, no rebuild.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { CORE_RPC: rpc } = require('/backend/mempool-config.json');
const { analyzeTransactionMedia } = require('/backend/package/api/transaction-media');
const { recoverBpub } = require('/backend/package/api/transaction-media/detectors/bpub');
const { imageMime } = require('/backend/package/api/transaction-media/image');
const txid = process.argv[2];
async function transaction() {
  const body = JSON.stringify({ jsonrpc: '1.0', id: 'bpub-check', method: 'getrawtransaction', params: [txid, true] });
  const auth = rpc.COOKIE ? fs.readFileSync(rpc.COOKIE_PATH, 'utf8').trim() : `${rpc.USERNAME}:${rpc.PASSWORD}`;
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: rpc.HOST, port: rpc.PORT, method: 'POST', path: '/', auth,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        data += chunk;
        if (data.length > 32 * 1024 * 1024) request.destroy(new Error('RPC response too large'));
      });
      response.on('error', reject);
      response.on('end', () => {
        clearTimeout(deadline);
        try {
          const decoded = JSON.parse(data);
          if (response.statusCode !== 200 || decoded.error) throw new Error(`RPC failed (HTTP ${response.statusCode}, code ${decoded.error?.code})`);
          resolve(decoded.result);
        } catch (error) { reject(error); }
      });
    });
    const deadline = setTimeout(() => request.destroy(new Error('RPC timeout after 30s')), 30000);
    request.on('error', error => { clearTimeout(deadline); reject(error); });
    request.end(body);
  });
}

function payloadHint(content) {
  const image = imageMime(content);
  if (image) return image;
  const hex = content.subarray(0, 8).toString('hex');
  if (content.toString('ascii', 4, 8) === 'ftyp') {
    return 'ISO BMFF (e.g. MP4/MOV): inspect brands/metadata; video not yet confirmed';
  }
  if (hex.startsWith('1a45dfa3')) return 'EBML (e.g. WebM/Matroska); audio/video not yet confirmed';
  if (content.toString('ascii', 0, 4) === 'OggS') return 'Ogg container; audio/video not yet confirmed';
  if (content.toString('ascii', 0, 4) === 'RIFF') return `RIFF container (${JSON.stringify(content.toString('ascii', 8, 12))})`;
  if (hex.startsWith('504b0304')) return 'ZIP container';
  if (content.toString('ascii', 0, 5) === '%PDF-') return 'PDF';
  if (hex.startsWith('1f8b')) return 'gzip';
  if (content.toString('ascii', 0, 3) === 'ID3') return 'ID3-tagged media (often MP3)';
  if (content.toString('ascii', 0, 4) === 'fLaC') return 'FLAC audio';
  return 'Unknown signature (not necessarily an image or video)';
}

(async () => {
  if (!/^[a-f0-9]{64}$/i.test(txid || '')) throw new Error('Pass a 64-character transaction ID');
  const raw = await transaction();
  const tx = {
    hex: raw.hex,
    vin: raw.vin.map(input => ({ scriptsig: input.scriptSig?.hex, witness: input.txinwitness })),
    vout: raw.vout.map(output => ({ scriptpubkey: output.scriptPubKey?.hex })),
  };
  console.log('Transaction:', txid);
  console.log('Media:', JSON.stringify(analyzeTransactionMedia(tx).summary || null));
  const decoded = recoverBpub(raw);
  if (!decoded) throw new Error('Running decoder did not validate BPUB; cannot confirm the displayed tag');
  console.log(`BPUB verified: version=${decoded.version}, decodedBytes=${decoded.content.length}, SHA-256 check passed`);
  console.log('Metadata:', JSON.stringify(decoded.metadata.slice(0, 4096)));
  console.log('Signature (64 bytes):', decoded.content.subarray(0, 64).toString('hex'));
  console.log('Payload SHA-256:', createHash('sha256').update(decoded.content).digest('hex'));
  console.log('Payload type hint:', payloadHint(decoded.content));
  if (process.argv.includes('--export-transaction')) {
    fs.writeFileSync('/backend/cache/bpub-diagnostic.json', JSON.stringify(raw), { mode: 0o600 });
    console.log('Exported public transaction to docker/data-knots/bpub-diagnostic.json on the host');
  }
})().catch(error => { console.error(`FAIL: ${error.message}`); process.exitCode = 1; });
