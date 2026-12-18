// Run from docker/: docker-compose exec -T api node < scripts/check-local-node.cjs
// Read-only checks using the API container's credentials; never print secrets.
const http = require('http');
const { CORE_RPC: rpc, MEMPOOL: mempoolConfig } = require('/backend/mempool-config.json');

function request(options, body, upgrade = false) {
  return new Promise((resolve, reject) => {
    const req = http.request(options);
    const deadline = setTimeout(() => req.destroy(new Error('timeout after 30s')), 30000);
    req.on('error', reject);
    req.on('close', () => clearTimeout(deadline));
    req.on('upgrade', (res, socket) => {
      clearTimeout(deadline);
      socket.destroy();
      resolve({ status: res.statusCode, body: '' });
    });
    req.on('response', res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        data += chunk;
        if (data.length > 64 * 1024 * 1024) req.destroy(new Error('response exceeds 64 MiB'));
      });
      res.on('error', reject);
      res.on('end', () => {
        clearTimeout(deadline);
        if (upgrade) reject(new Error(`WebSocket returned HTTP ${res.statusCode}, expected 101`));
        else resolve({ status: res.statusCode, body: data });
      });
    });
    req.end(body);
  });
}

async function check(label, operation, summarize) {
  const start = Date.now();
  try {
    const result = await operation();
    console.log(`OK ${label} (${Date.now() - start} ms): ${summarize(result)}`);
    return result;
  } catch (error) {
    console.log(`FAIL ${label} (${Date.now() - start} ms): ${error.message}`);
    process.exitCode = 1;
    return undefined;
  }
}

async function call(method, params = []) {
  const body = JSON.stringify({ jsonrpc: '1.0', id: 'diagnostic', method, params });
  const response = await request({
    hostname: rpc.HOST, port: rpc.PORT, path: '/', method: 'POST',
    auth: `${rpc.USERNAME}:${rpc.PASSWORD}`,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, body);
  let decoded;
  try { decoded = JSON.parse(response.body); }
  catch { throw new Error(`HTTP ${response.status}: non-JSON response`); }
  if (decoded.error) throw new Error(`RPC ${decoded.error.code}: ${decoded.error.message}`);
  if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
  return decoded.result;
}

async function api(hostname, port) {
  const res = await request({ hostname, port, path: '/api/v1/backend-info' });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  JSON.parse(res.body);
  return 'HTTP 200, valid JSON';
}

async function websocket(hostname, port, path) {
  return request({ hostname, port, path, headers: {
    Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
  } }, undefined, true);
}

async function spamApi(hostname, port) {
  // Invalid hash deliberately avoids querying Bitcoin Core. Our route returns
  // 400; an upstream image without the custom endpoint returns 404.
  const res = await request({ hostname, port, path: '/api/v1/block/not-a-hash/media-stats' });
  if (res.status !== 400) throw new Error(`HTTP ${res.status}, expected 400 from the custom spam endpoint`);
  return 'custom spam endpoint is present';
}

async function spamStats(hash) {
  // Direct API calls bypass nginx/browser caching to measure backend reuse.
  const res = await request({ hostname: '127.0.0.1', port: 8999,
    path: `/api/v1/block/${hash}/media-stats?metric=bytes` });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const stats = JSON.parse(res.body);
  if (!Number.isSafeInteger(stats.spamSize) || !Number.isSafeInteger(stats.totalTxSize) ||
      stats.spamSize < 0 || stats.totalTxSize <= 0 || stats.spamSize > stats.totalTxSize) {
    throw new Error('incomplete or invalid spam byte totals');
  }
  return stats;
}

(async () => {
  await check('API directly', () => api('127.0.0.1', 8999), String);
  await check('API through web', () => api('web', 8080), String);
  await check('Spam API directly', () => spamApi('127.0.0.1', 8999), String);
  await check('Spam API through web', () => spamApi('web', 8080), String);
  await check('WebSocket directly', () => websocket('127.0.0.1', 8999, '/'), r => `HTTP ${r.status}`);
  await check('WebSocket through web', () => websocket('web', 8080, '/api/v1/ws'), r => `HTTP ${r.status}`);
  const info = await check('getblockchaininfo', () => call('getblockchaininfo'), r => `${r.chain}, height=${r.blocks}, initialblockdownload=${r.initialblockdownload}`);
  await check('txindex', () => call('getindexinfo', ['txindex']), r => JSON.stringify(r));
  if (!info) return;
  if (mempoolConfig.BLAKE2B) {
    const { validateKnotsChain, validateKnotsWeightLimit } = require('/backend/package/api/knots');
    await check('Knots BLAKE2b chain', async () => {
      validateKnotsChain(info);
      return info;
    }, r => `native difficulty=${r.difficulty_blake2b}`);
    await check('Knots block weight limit', async () => {
      validateKnotsWeightLimit(await call('getdeploymentinfo'), mempoolConfig.BLOCK_WEIGHT_UNITS);
      return mempoolConfig.BLOCK_WEIGHT_UNITS;
    }, r => `${r} WU`);
  }
  const height = Math.max(0, info.blocks - 7);
  const hash = await check(`getblockhash ${height}`, () => call('getblockhash', [height]), String);
  if (!hash) return;
  const describeSpam = r => `${r.spamSize}/${r.totalTxSize} B (${(100 * r.spamSize / r.totalTxSize).toFixed(1)}%)`;
  await check('Spam byte stats (first request)', () => spamStats(hash), describeSpam);
  await check('Spam byte stats (repeat request)', () => spamStats(hash), describeSpam);
  const block = await check('getblock verbosity=2', () => call('getblock', [hash, 2]), r => `${r.tx.length} transactions`);
  const tx = block?.tx.find(t => t.vin?.some(v => v.txid));
  if (!tx) return;
  await check('getrawtransaction (confirmed)', () => call('getrawtransaction', [tx.txid, true]), r => r.txid);
  const parent = tx.vin.find(v => v.txid).txid;
  await check('getrawtransaction (previous output)', () => call('getrawtransaction', [parent, true]), r => r.txid);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
