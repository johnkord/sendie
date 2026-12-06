import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chat, exactDownload, expectDialog, fileOffer, join, protectedMesh, snapshot, twoPeers, unique } from './driver.mjs';

// Optional local experiment. The normal release journeys keep their smaller fixture.
export async function forwardingBenchmark(driver, movie, count, path) {
  const { a, b, link } = await twoPeers(driver);
  const recipients = [b];
  if (count === 3) {
    const c = await driver.peer('late');
    await join(c, link);
    await protectedMesh(a, b, c);
    recipients.push(c);
  }
  const endpoints = [a, ...recipients];
  const probes = await Promise.all(endpoints.map(e => e.context.newCDPSession(e.page)));
  const heap = async () => (await Promise.all(probes.map(p => p.send('Runtime.getHeapUsage'))))
    .reduce((sum, sample) => sum + sample.usedSize, 0);
  const bytes = await movie();
  const digest = createHash('sha256').update(bytes).digest('hex');
  const name = 'full-app-movie-benchmark.webm';
  if (path === 'watch') {
    await a.page.getByTitle('Show watch party').click();
    await a.page.getByRole('radio', { name: /Send and watch/ }).check();
  }
  const baseHeap = await heap();
  const baseWire = (await snapshot(a.page)).wire.bytes;
  let peak = baseHeap;
  const start = performance.now();
  const receive = recipients.map(async e => {
    const consent = expectDialog(e, message => message.includes(name));
    if (path === 'file') {
      const [download] = await Promise.all([e.page.waitForEvent('download'), consent]);
      await exactDownload(download, bytes, name);
      // Exercise the decoder on the actual downloaded file. The benchmark alone supplies
      // a file picker in the recipient document to model opening the download locally.
      const picker = await e.page.evaluateHandle(() => document.createElement('input'));
      await picker.evaluate(el => { el.type = 'file'; });
      await picker.setInputFiles(await download.path());
      await picker.evaluate(async el => {
        const video = document.createElement('video');
        const url = URL.createObjectURL(el.files[0]);
        try {
          await new Promise((resolve, reject) => {
            video.onloadeddata = resolve;
            video.onerror = () => reject(new Error('Downloaded video did not decode'));
            video.src = url;
          });
        } finally { video.removeAttribute('src'); video.load(); URL.revokeObjectURL(url); }
      });
      await picker.dispose();
    } else {
      await consent;
      await e.page.waitForFunction(() => document.querySelector('video[src^="blob:"]')?.readyState >= 2);
    }
    return performance.now();
  });
  const send = path === 'watch'
    ? a.page.locator('input[type=file][accept*="video"]').setInputFiles({ name, buffer: bytes, mimeType: 'video/webm' })
    : fileOffer(a, name, bytes, 'video/webm');
  let sampling = true;
  async function sample() {
    while (sampling) {
      peak = Math.max(peak, await heap());
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  const samplingDone = sample();
  try {
    const probeChat = async () => {
      await a.page.waitForFunction(base => window.__fullAppObservation.snapshot().wire.bytes > base + 65536, baseWire,
        { polling: 10 });
      const sentBytes = (await snapshot(a.page)).wire.bytes - baseWire;
      assert.ok(sentBytes < bytes.length * recipients.length, 'chat must start before all payload bytes are sent');
      const sent = performance.now();
      await chat(a, recipients, unique('benchmark-chat'));
      return { sent, elapsed: performance.now() - sent };
    };
    const [ready, probe] = await Promise.all([Promise.all(receive), probeChat(), send]);
    const end = Math.max(...ready);
    assert.ok(probe.sent < end, 'chat must start during delivery');
    if (path === 'watch') {
      for (const e of recipients)
        assert.ok(await e.page.evaluate(hash => window.__fullAppObservation.movieMatches(hash), digest));
    }
    const wire = (await snapshot(a.page)).wire.bytes - baseWire;
    console.log(JSON.stringify({ path, count, sourceBytes: bytes.length, sha256: digest, senderWireBytes: wire,
      lastRecipientMs: Math.round(end - start), peakJsHeapDeltaMiB: +((peak - baseHeap) / 1048576).toFixed(1),
      chatMs: Math.round(probe.elapsed) }));
  } finally {
    sampling = false;
    await samplingDone;
    await Promise.all(probes.map(p => p.detach()));
  }
}
