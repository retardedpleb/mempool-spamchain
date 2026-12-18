// From docker/: docker-compose exec -T api node - TXID < scripts/check-jxl-preview.cjs
// Read-only: inspect the exact extracted bytes and run the installed, limited decoder.
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { CORE_RPC: rpc } = require('/backend/mempool-config.json');
const { analyzeTransactionMedia } = require('/backend/package/api/transaction-media');
const { readScript } = require('/backend/package/api/transaction-media/script');
const txid = process.argv[2];
const dump = process.argv.includes('--dump');

async function transaction() {
  const body = JSON.stringify({ jsonrpc: '1.0', id: 'jxl-check', method: 'getrawtransaction', params: [txid, true] });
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

(async () => {
  if (!/^[a-f0-9]{64}$/i.test(txid || '')) throw new Error('Pass a 64-character transaction ID');
  for (const path of ['/usr/local/bin/spamchain-jxl-preview', '/usr/local/libexec/spamchain-jxl-preview']) {
    fs.accessSync(path, fs.constants.X_OK);
    console.log(`OK executable: ${path}`);
  }
  const raw = await transaction();
  if (process.argv.includes('--export-transaction')) {
    fs.writeFileSync('/backend/cache/jxl-diagnostic.json', JSON.stringify(raw), { mode: 0o600 });
    console.log('Exported public transaction to docker/data-knots/jxl-diagnostic.json on the host');
  }
  // Normalize only current transaction data, with no parent transaction RPCs.
  const tx = {
    vin: raw.vin.map(input => ({ scriptsig: input.scriptSig?.hex, witness: input.txinwitness })),
    vout: raw.vout.map(output => ({ scriptpubkey: output.scriptPubKey?.hex })),
  };
  const { summary, content } = analyzeTransactionMedia(tx);
  console.log('Media:', JSON.stringify(summary));
  if (!content) throw new Error('No embedded image extracted');
  console.log(`Input: ${content.length} bytes, signature=${content.subarray(0, 16).toString('hex')}, sha256=${createHash('sha256').update(content).digest('hex')}`);
  // Small public transaction payloads can be reproduced locally without node access.
  if (dump && content.length <= 16384) console.log('JXL base64:', content.toString('base64'));
  const signature = Buffer.from('0000000c4a584c200d0a870a', 'hex');
  for (const [i, input] of tx.vin.entries()) {
    for (const [j, hex] of (input.witness || []).entries()) {
      const bytes = Buffer.from(hex, 'hex');
      const pushes = readScript(bytes).filter(Buffer.isBuffer);
      const joined = Buffer.concat(pushes);
      if (bytes.includes(signature) || joined.includes(signature)) {
        console.log(`Witness ${i}:${j}: bytes=${bytes.length}, signatureOffset=${bytes.indexOf(signature)}, pushLengths=${pushes.map(p => p.length).join(',')}, joinedBytes=${joined.length}, joinedSignatureOffset=${joined.indexOf(signature)}`);
        if (dump && joined.length <= 16384 && joined.includes(signature) && !joined.equals(bytes)) {
          console.log('Joined JXL base64:', joined.subarray(joined.indexOf(signature)).toString('base64'));
        }
      }
    }
  }
  if (summary?.mime !== 'image/jxl') throw new Error('Selected image is not JXL');
  const variants = [['Original', content]];
  if (raw.hex) {
    const serialized = Buffer.from(raw.hex, 'hex');
    const start = serialized.indexOf(signature);
    console.log(`Full transaction: ${serialized.length} bytes, JXL offset=${start}`);
    if (start >= 0) variants.push(['Full transaction from JXL signature', serialized.subarray(start)]);
  }
  if (content.subarray(0, 12).equals(signature)) {
    const parts = [];
    for (let offset = 12; offset + 8 <= content.length;) {
      const size = content.readUInt32BE(offset);
      const kind = content.toString('ascii', offset + 4, offset + 8);
      console.log(`Box: ${kind}, offset=${offset}, size=${size}, available=${content.length - offset}`);
      if (size < 8 || offset + size > content.length) break;
      if (kind === 'jxlp' && size >= 12) parts.push(content.subarray(offset + 12, offset + size));
      if (kind === 'jxlc') parts.push(content.subarray(offset + 8, offset + size));
      offset += size;
    }
    if (parts.length) variants.push(['Codestream only', Buffer.concat(parts)]);
  }
  for (const [label, bytes] of variants) {
  await new Promise(resolve => {
    const child = execFile('/usr/local/bin/spamchain-jxl-preview', [], {
      encoding: 'buffer', maxBuffer: 2 * 1024 * 1024, timeout: 15000, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      console.log(`Decoder (${label}, ${bytes.length} bytes):`, JSON.stringify({ code: error?.code ?? 0, signal: error?.signal, killed: error?.killed,
        outputBytes: stdout.length, stderr: stderr.toString('utf8').slice(0, 4096) }));
      if (error) { process.exitCode = 1; }
      else if (stdout.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && stdout.length >= 24) {
        console.log(`OK PNG: ${stdout.readUInt32BE(16)} x ${stdout.readUInt32BE(20)}`);
      } else { console.log('FAIL: output is not PNG'); process.exitCode = 1; }
      resolve();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
  });
  }
})().catch(error => { console.error(`FAIL: ${error.message}`); process.exitCode = 1; });
