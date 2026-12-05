import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chromium, firefox } from 'playwright-core';
import { publicHost } from './target.mjs';

const remote = publicHost(process.argv.slice(2));
const origin = remote ? `https://${remote}` : `https://localhost:${Number(process.env.SENDIE_PORT)}`;
const localTrust = remote ? [] : [
  `--ignore-certificate-errors-spki-list=${createHash('sha256').update(
    new X509Certificate(readFileSync('/trust/chain.pem')).publicKey.export({ format: 'der', type: 'spki' }),
  ).digest('base64')}`,
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
];
for (const engine of remote ? [chromium, firefox] : [chromium]) {
  const browser = await engine.launch(engine === chromium ? { args: [
    ...localTrust, '--disable-quic', '--disable-background-networking', '--no-proxy-server',
  ] } : {});
  try { await verifyBrowser(browser); }
  finally { await browser.close(); }
}

async function verifyBrowser(browser) {
  const page = await browser.newPage({ bypassCSP: false });
  await page.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
  const response = await page.goto(origin);
  assert.equal(response.status(), 200);
  const result = await page.evaluate(async () => {
    const tinyWasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    const pageCouldCompile = await WebAssembly.compile(tinyWasm).then(() => true, () => false);
    if (pageCouldCompile) throw Error('document unexpectedly permitted Wasm compilation outside its worker');
    const worker = new Worker('/pq-v2/worker.js', { type: 'module' });
    const certificateBytes = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('provider identity timeout')), 25000);
      worker.onmessage = e => {
        if (e.data.id !== 1) return;
        clearTimeout(timer);
        if (!(e.data.result instanceof Uint8Array)) return reject(Error('provider refused identity'));
        resolve(e.data.result.byteLength);
      };
      worker.onerror = () => { clearTimeout(timer); reject(Error('worker did not load under CSP')); };
      worker.postMessage({ id: 1, op: 'identity' });
    }).finally(() => worker.terminate());
    const endpoint = '/hubs/v3/signaling';
    const offer = await fetch(`${endpoint}/negotiate?negotiateVersion=1`, { method: 'POST' });
    if (!offer.ok) throw Error(`negotiate ${offer.status}`);
    const { connectionToken } = await offer.json();
    if (!connectionToken) throw Error('missing SignalR token');
    const ws = new WebSocket(`wss://${location.host}${endpoint}?id=${encodeURIComponent(connectionToken)}`);
    const handshake = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('SignalR handshake timeout')), 8000);
      ws.onopen = () => ws.send('{"protocol":"json","version":1}\x1e');
      ws.onmessage = e => { clearTimeout(timer); resolve(e.data.split('\x1e')[0]); };
      ws.onerror = () => { clearTimeout(timer); reject(Error('same-origin websocket refused')); };
    }).finally(() => ws.close());
    return { certificateBytes, handshake };
  });
  assert.ok(result.certificateBytes > 100, 'ML-DSA certificate returned by the real Wasm module');
  assert.deepEqual(JSON.parse(result.handshake), {});
  console.log(`${browser.browserType().name()} ${browser.version()}: real module worker/Wasm identity and same-origin SignalR websocket handshake passed.`);
}
