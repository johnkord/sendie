import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { api, readInvite, waitAdmission } from './admission.mjs';
import {
  assertEncryptedDelta, button, chat, check, confirmed, createRoom, exactDownload, expectDialog,
  fileOffer, fixtureData, inspected, inviteField, join, markers, protectedMesh, snapshot, startPendingCamera, timeout, twoPeers, unique,
  upload, waitCount,
} from './driver.mjs';

async function noContent(endpoint, earlierDownloads = 0, tlsAllowed = false) {
  const p = endpoint.page, s = await snapshot(p);
  assert.equal(await confirmed(p).count(), 0);
  assert.equal(s.everJoined, false, 'a denied or not-yet-admitted member was transiently authorized');
  assert.equal(s.workers.filter(w => w.grants || w.media.length || w.messages).length, 0, 'member grants, content or frames before invite authorization');
  if (!tlsAllowed) assert.ok(!s.workers.some(w => w.ready), 'unexpected ready TLS worker');
  assert.equal(s.attachedReceivers + s.locallyCapturing, 0, 'premature capture or media attachment');
  assert.equal(await p.locator('video[src^="blob:"]').count(), 0, 'movie delivered before authorization');
  assert.equal(await p.getByPlaceholder('Message. Enter to send.').count(), 0);
  assert.equal(endpoint.unexpectedDialogs, 0, 'unsolicited offer before authorization');
  assert.equal(endpoint.downloads, earlierDownloads, 'unsolicited download before authorization');
}

async function admission(d) {
  const host = await d.peer('host'), guest = await d.peer('guest');
  await guest.page.goto(`${d.origin}/admin`);
  await guest.page.getByRole('heading', { name: 'Authentication required' }).waitFor();
  for (const [path, method] of [['/api/admin/users', 'GET'], [api, 'POST']]) {
    const response = await guest.context.request.fetch(`${d.origin}${path}`, { method, maxRedirects: 0 });
    assert.ok([401, 403].includes(response.status()), `anonymous ${method} ${path} was not refused`);
  }
  for (const path of ['/api/sessions', '/api/v2/sessions', '/hubs/signaling/negotiate?negotiateVersion=1',
    '/hubs/v2/signaling/negotiate?negotiateVersion=1']) {
    const r = await guest.context.request.post(`${d.origin}${path}`, { maxRedirects: 0 });
    assert.ok([404, 410].includes(r.status()), 'old HTTP or signaling endpoint is still active');
  }
  await host.page.goto(`${d.origin}/`);
  await button(host.page, 'Admin').click();
  await host.page.getByRole('heading', { name: 'Admin Panel' }).waitFor();
  const syntheticId = `900000000${randomInt(100000000, 999999999)}`;
  await host.page.getByPlaceholder(/Discord User ID/).fill(syntheticId);
  const [added] = await Promise.all([host.page.waitForResponse(r => r.request().method() === 'POST' &&
    new URL(r.url()).pathname === `/api/admin/users/${syntheticId}`), button(host.page, 'Add User').click()]);
  assert.equal(added.status(), 201);
  await inspected(added.body());
  let row = host.page.getByRole('row').filter({ hasText: syntheticId });
  await row.waitFor();
  await host.page.reload();
  row = host.page.getByRole('row').filter({ hasText: syntheticId });
  await row.waitFor();
  await Promise.all([expectDialog(host, text => text.includes(syntheticId)), button(row, 'Remove').click()]);
  await row.waitFor({ state: 'detached' });
  await button(host.page, /Back to App/).click();
  check('admin add, persisted reload and remove; anonymous admin and create refused');
  const link = await createRoom(host, d.origin);
  assert.ok(await upload(host.page).isEnabled(), 'admitted host can queue files before a guest joins');
  const { id, k } = readInvite(link, d.origin);
  const oldLinks = [`${d.origin}/s/${id}#k=${k}`, `${d.origin}/v2/s/${id}#k=${k}`];
  for (const old of oldLinks) {
    const resp = await guest.page.goto(old);
    if (![404, 410].includes(resp?.status())) {
      await guest.page.getByText(/expired|legacy|older (?:room|version)|retired|old invite/i).first().waitFor();
      await guest.page.waitForFunction(() => !location.hash);
    }
  }
  await guest.page.goto(`${d.origin}/v3/s/${id}#k=${k}`);
  await guest.page.getByText(/incomplete|complete.*invite|invalid.*invite/i).first().waitFor();
  assert.equal(guest.oldHub + guest.v3Hub, 0, 'legacy or incomplete invitation started signaling');
  await join(guest, link);
  await protectedMesh(host, guest);
  check('authenticated v3 Create, share/copy, retired v1/v2 and incomplete links refused, anonymous one-click join');
  // The signed-in home form is separate from the anonymous direct-link flow.
  // A distinct non-creator can paste a link without resurrecting the creator's ephemeral key.
  const member = await d.peer('member');
  await member.page.goto(d.origin);
  const paste = member.page.getByRole('textbox', { name: /invite link/i });
  await paste.fill(oldLinks[1]);
  await button(member.page, 'Join session').click();
  await member.page.getByText(/invitation has expired|older version|retired/i).first().waitFor();
  assert.equal(member.oldHub + member.v3Hub, 0);
  await join(member, link, { paste: true });
  await protectedMesh(host, guest, member);
  check('non-creator home paste rejected an old invitation and joined the real, already active mesh');
}

async function accepted(from, to, prepared = fixtureData()) {
  const { name, file, marker } = prepared;
  await markers(from.page, name, marker, [...file.subarray(199, 247)], file.subarray(199, 247).toString('base64'));
  const before = await snapshot(from.page);
  const dialogs = to.dialogs;
  const [, download] = await Promise.all([
    expectDialog(to, message => message.includes('wants to send you') && message.includes(name)),
    to.page.waitForEvent('download'),
    fileOffer(from, name, file)]);
  await exactDownload(download, file, name);
  const row = from.page.getByTestId('file-transfer').filter({ hasText: name });
  await row.getByRole('list', { name: 'Recipient delivery' }).getByText(/Received in browser/).waitFor();
  assert.equal(to.dialogs, dialogs + 1, 'each fresh offer requires exactly one consent dialog');
  assertEncryptedDelta(before, await snapshot(from.page), file.length);
  return name;
}

async function declined(a, b) {
  const refused = fixtureData(), downloads = b.downloads, dialogs = b.dialogs;
  await markers(a.page, refused.name, refused.marker);
  const preRefusal = await snapshot(a.page);
  await Promise.all([expectDialog(b, t => t.includes('wants to send you') && t.includes(refused.name), false),
    fileOffer(a, refused.name, refused.file)]);
  await a.page.getByTestId('file-transfer').filter({ hasText: refused.name }).getByText(/: Declined$/).waitFor();
  assert.equal(b.dialogs, dialogs + 1);
  assert.equal(b.downloads, downloads);
  const postRefusal = await snapshot(a.page);
  assert.ok(postRefusal.wire.bytes - preRefusal.wire.bytes < 4096, 'declining still sent bulk payload');
}

async function delivery(d) {
  const { a, b } = await twoPeers(d);
  const text = unique('hello'), before = await snapshot(a.page);
  await chat(a, [b], text);
  assertEncryptedDelta(before, await snapshot(a.page), text.length);
  await chat(b, [a], unique('reply'));
  check('real chat in both directions; only v3-channel TLS application-data records');
  await declined(a, b);
  check('refused real file offer: no download, no payload-sized writes');
  await accepted(a, b);
  assert.equal(b.downloads, 1);
  check('accepted file: exact 163,977-byte browser download, consent, sender completion and encrypted wire');
}

async function reconnect(d) {
  const { a, b, link } = await twoPeers(d, { interruptGuest: true });
  await declined(a, b);
  const since = b.admissions.length, timeOrigin = await b.page.evaluate(() => performance.timeOrigin);
  const camera = await startPendingCamera(b.page);
  const oldWorkers = await Promise.all([a, b].map(async e => (await snapshot(e.page)).workers.length));

  await b.page.evaluate(() => window.interruptGuestSignaling());
  const admission = await waitAdmission(b, readInvite(link, d.origin), since, true, timeout);
  assert.equal(admission.host, false);
  assert.equal(await b.page.evaluate(() => performance.timeOrigin), timeOrigin, 'guest reloaded instead of rejoining');
  await protectedMesh(a, b);
  for (const [i, e] of [a, b].entries()) {
    const { workers } = await snapshot(e.page);
    assert.ok(workers.slice(0, oldWorkers[i]).every(w => w.closed), 'old worker survived interruption');
    assert.ok(workers.slice(oldWorkers[i]).some(w => w.ready && !w.closed), 'missing fresh protected channel');
  }
  await camera.evaluate(permission => permission.grant());
  await b.page.waitForFunction(permission => permission.track?.readyState === 'ended', camera);
  await chat(b, [a], unique('rejoined'));
  await chat(a, [b], unique('reply'));
  check('initial offer prompted; guest rejoined in the same document, both peers authenticated again and exchanged chat');
  const name = await accepted(a, b);
  await b.page.getByTestId('file-transfer').filter({ hasText: name }).getByText('Received in browser', { exact: true }).waitFor();
  await declined(a, b);
  await accepted(b, a);
  assert.equal(b.downloads, 1);
  assert.ok((await snapshot(a.page)).workers.every(w => !w.media.length), 'stale camera permission shared media');
  check('fresh file consent, exact downloads and sender receipts in both directions; declined offer delivered nothing');
}

const presented = (p, values) => p.waitForFunction(wanted => {
  const got = window.__fullAppObservation.presented();
  return Object.entries(wanted).every(([key, value]) => got[key] === value);
}, values, { polling: 125 });

async function frame(from, to, source, fromWorker = 0) {
  const seen = (p, direction, start) => p.waitForFunction(({ source, direction, start }) => {
    const s = window.__fullAppObservation.snapshot();
    return (s.livePCs === 0 && s.workers.some(w => w.ready && w.closed)) ||
      s.workers.slice(start).some(w => !w.closed && w.media.some(f => f.source === source && f.direction === direction));
  }, { source, direction, start })
    .catch(() => { throw new Error(`Timed out waiting for the first protected ${direction} ${source} frame`); });
  await Promise.all([seen(from.page, 'send', fromWorker), seen(to.page, 'receive', 0)]);
  const get = async (e, dir, start) => (await snapshot(e.page)).workers.slice(start).filter(w => !w.closed).flatMap(w => w.media)
    .find(f => f.source === source && f.direction === dir);
  const [s, r] = await Promise.all([get(from, 'send', fromWorker), get(to, 'receive', 0)]);
  assert.ok(s && r, `protected connection closed before first ${source} frame was authenticated`);
  assert.ok(Number.isSafeInteger(s.keyId) && s.keyId > 0);
  assert.equal(r.keyId, s.keyId, 'authenticated receiver mapped a different source key');
  assert.ok(s.inputBytes > 0 && s.outputBytes >= s.inputBytes + 17, 'missing SFrame overhead at send');
  assert.ok(r.outputBytes > 0 && r.inputBytes >= r.outputBytes + 17, 'missing authenticated SFrame removal before decode');
  return s.keyId;
}

async function startScreen(e) {
  await e.page.getByLabel(/Include audio/).check();
  await button(e.page, /Share screen/i).click();
}
async function media(d) {
  const { a, b } = await twoPeers(d);
  await button(a.page, 'Start voice').click();
  const mic = await frame(a, b, 'mic');
  await presented(b.page, { mic440: true });
  check('microphone first SFrame and decoded 440 Hz at the voice receiver');
  await button(a.page, 'Start camera').click();
  const camera = await frame(a, b, 'camera');
  await presented(b.page, { greenCamera: true });
  check('camera first SFrame and moving green capture at the camera tile');
  await startScreen(a);
  const screen = await frame(a, b, 'screen'), audio = await frame(a, b, 'screen-audio');
  assert.equal(new Set([mic, camera, screen, audio]).size, 4, 'two source transforms reused the same SFrame key ID');
  await presented(b.page, { redScreen: true, greenCamera: true, mic440: true, screen880: true, screenInVoice: false, micInScreen: false });
  check('four distinct source keys, screen-audio decoded at screen only, camera and voice still correctly routed');
  await a.page.getByTitle(/Pick a video input device/).selectOption('blue');
  await presented(b.page, { blueCamera: true, redScreen: true, mic440: true, screen880: true });
  await a.page.getByTitle('Mute', { exact: true }).click();
  await presented(b.page, { mic440: false, screen880: true });
  await a.page.getByTitle('Unmute', { exact: true }).click();
  await presented(b.page, { mic440: true, screen880: true });
  await a.page.getByTitle('Stop sharing video', { exact: true }).click();
  await presented(b.page, { cameras: 0, redScreen: true, screen880: true, mic440: true });
  await button(a.page, 'Start camera').click();
  await presented(b.page, { blueCamera: true, redScreen: true });
  await a.page.getByTitle('Stop sharing your screen', { exact: true }).click();
  await presented(b.page, { screens: 0, blueCamera: true, mic440: true });
  await a.page.getByLabel(/Include audio/).uncheck();
  await button(a.page, /Share screen/i).click();
  await presented(b.page, { redScreen: true, screen880: false, blueCamera: true, mic440: true });
  await a.page.getByTitle('Stop sharing your screen', { exact: true }).click();
  await a.page.getByTitle('Stop sharing audio', { exact: true }).click();
  await a.page.getByTitle('Stop sharing video', { exact: true }).click();
  await presented(b.page, { cameras: 0, screens: 0, mic440: false });
  await a.page.waitForFunction(() => window.__fullAppObservation.snapshot().locallyCapturing === 0);
  check('camera replacement/restart, voice mute/unmute, independent stops and restart without screen audio');
  await button(b.page, 'Start voice').click();
  const reverse = await frame(b, a, 'mic');
  assert.notEqual(reverse % 2, mic % 2, 'opposite sender direction reused the same key namespace');
  await presented(a.page, { mic440: true });
  await b.page.getByTitle('Stop sharing audio', { exact: true }).click();
  check('reverse-direction protected first frame and authenticated decode in the other browser');
}

async function startMovie(from, to, movie) {
  const bytes = await movie(), name = `${unique('movie')}.webm`;
  await from.page.getByTitle('Show watch party').click();
  await from.page.getByRole('radio', { name: /Send and watch/ }).check();
  await markers(from.page, name, [...bytes.subarray(420, 486)], bytes.subarray(420, 486).toString('base64'));
  const before = await snapshot(from.page);
  await Promise.all([expectDialog(to, t => t.includes('watch party') && t.includes(name)),
    from.page.locator('input[type=file][accept*="video"]').setInputFiles({ name, mimeType: 'video/webm', buffer: bytes })]);
  const digest = createHash('sha256').update(bytes).digest('hex');
  await movieReady(to.page, digest);
  assertEncryptedDelta(before, await snapshot(from.page), bytes.length);
  return { digest, name };
}
async function movieReady(page, digest) {
  await page.waitForFunction(() => {
    const v = document.querySelector('video[src^="blob:"]');
    return v?.readyState >= 2 && v.videoWidth === 160 && v.videoHeight === 96 && v.duration > 19 && !v.error;
  });
  assert.ok(await page.evaluate(d => window.__fullAppObservation.movieMatches(d), digest), 'forwarded movie is not byte-identical');
}
async function startWatchIfPaused(page) {
  // Autoplay may change Play to Pause between a visibility check and a locator click.
  await page.getByTitle(/^(Play|Pause) \(synced for everyone\)$/).evaluate(button => {
    if (button.title === 'Play (synced for everyone)') button.click();
  });
}
async function watch(d, movie) {
  const { a, b } = await twoPeers(d);
  await startMovie(a, b, movie);
  check('follower accepted complete forwarded WebM; decoder opened the byte-identical movie without a local file');
  const play = a.page.getByTitle('Play (synced for everyone)'), pause = a.page.getByTitle('Pause (synced for everyone)');
  const waitPlayer = (p, wanted) => p.waitForFunction(({ paused, position, rate }) => {
    const v = document.querySelector('video[src^="blob:"]');
    return v && (paused == null || v.paused === paused) && (position == null || v.currentTime >= position)
      && (rate == null || Math.abs(v.playbackRate - rate) <= 0.08);
  }, wanted);
  await a.page.getByTitle('2 of 2 peers ready').waitFor();
  await startWatchIfPaused(a.page);
  await Promise.all([a, b].map(e => waitPlayer(e.page, { paused: false, position: 0.4 })));
  await pause.click();
  await waitPlayer(b.page, { paused: true });
  await a.page.getByTitle('Forward 10 seconds (synced for everyone)').click();
  await waitPlayer(b.page, { paused: true, position: 9.5 });
  await a.page.getByTitle('Playback rate (synced for everyone)').selectOption('1.5');
  await play.click();
  await waitPlayer(b.page, { paused: false, position: 10, rate: 1.5 });
  await a.page.getByTitle('Leave the watch party').click();
  await b.page.locator('video[src^="blob:"]').waitFor({ state: 'detached' });
  check('host play, pause, seek, rate and leave propagated to the follower player');
}

async function unplayableMovie(d, movie) {
  const { a, b, link } = await twoPeers(d);
  const c = await d.peer('late');
  await join(c, link);
  await protectedMesh(a, b, c);
  // A local policy gives exactly one viewer a real media-load error for the same valid movie.
  await c.page.evaluate(() => {
    const policy = document.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "media-src 'none'";
    document.head.append(policy);
  });
  await Promise.all([expectDialog(c, t => t.includes('watch party')), startMovie(a, b, movie)]);
  await c.page.getByText('This browser could not play the forwarded movie.').waitFor();
  await a.page.getByTitle('2 of 2 peers ready').waitFor();
  await a.page.getByText('Sending to viewers...', { exact: true }).waitFor({ state: 'hidden' });
  await button(c.page, 'Decline').click();
  await chat(c, [a, b], unique('left-watch-party'));
  await startWatchIfPaused(a.page);
  await b.page.waitForFunction(() => {
    const video = document.querySelector('video[src^="blob:"]');
    return video && !video.paused && video.currentTime > 0.4;
  });
  check('a decoder failure releases the host and playable viewer; the third participant can leave the party and chat');
}

async function mesh(d) {
  const { a, b, link } = await twoPeers(d);
  assert.equal(await b.page.getByTitle('Kick from session').count(), 0);
  await a.page.getByTitle('Everyone can send files').click();
  await b.page.getByText('Only the host can send files in this session', { exact: true }).first().waitFor();
  assert.ok(await upload(b.page).isDisabled());
  await b.page.getByText('Send a chat message or wait for a file offer from the host.').waitFor();
  assert.ok(await upload(a.page).isEnabled());
  await a.page.getByTitle('Only you can send files').click();
  await b.page.waitForFunction(() => !document.querySelector('input[type=file][multiple]').disabled);
  await a.page.getByTitle(/Lock session to prevent/).click();
  await b.page.getByText('This session is locked by the host').waitFor();
  const c = await d.peer('late');
  await join(c, link, { success: false });
  await c.page.getByText(/locked.*prevented|Session is locked/i).first().waitFor();
  assert.ok(await upload(c.page).isDisabled(), 'locked-room refusal must disable file selection');
  await noContent(c);
  await button(c.page, 'Leave session').click();
  await c.page.waitForURL(d.origin + '/');
  await a.page.getByTitle(/Unlock session to allow/).click();
  await inviteField(a.page).waitFor();
  check('host-only file policy, lock and rejected ordinary guest admission');
  const guestFile = fixtureData();
  await b.page.getByTitle('Enable broadcast mode').click();
  await accepted(b, a, guestFile);
  const guestOffers = await b.page.getByRole('heading', { name: guestFile.name, exact: true }).count();
  await a.page.getByTitle('Everyone can send files').click();
  await b.page.getByText('Only the host can send files in this session', { exact: true }).first().waitFor();
  const privateChat = unique('existing-peers-only'), retained = fixtureData();
  const [lateDownload] = await Promise.all([c.page.waitForEvent('download'),
    expectDialog(c, t => t.includes('wants to send you') && t.includes(retained.name)),
    join(c, link, { beforeAdmission: async () => {
      await chat(a, [b], privateChat);
      await a.page.getByTitle('Enable broadcast mode').click();
      await accepted(a, b, retained);
      await noContent(c);
      assert.equal(c.dialogs, 0, 'retained-file offer before server admission');
    } })]);
  await exactDownload(lateDownload, retained.file, retained.name);
  await a.page.getByTitle('Disable broadcast mode').click();
  await protectedMesh(a, b, c);
  assert.equal(await b.page.getByRole('heading', { name: guestFile.name, exact: true }).count(), guestOffers,
    'a restricted guest dispatched another retained file');
  assert.equal(await c.page.getByRole('heading', { name: guestFile.name, exact: true }).count(), 0);
  await a.page.getByTitle('Only you can send files').click();
  await b.page.waitForFunction(() => !document.querySelector('input[type=file][multiple]').disabled);
  await b.page.getByTitle('Disable broadcast mode').click();
  assert.equal(await c.page.getByText(privateChat, { exact: true }).count(), 0);
  check('busy pair shared chat/file during delayed real negotiation; no chat replay, retained file offered after automatic join');
  for (const [sender, otherGuest] of [[b, c], [c, b]]) {
    const before = await snapshot(sender.page);
    await chat(sender, [a, otherGuest], unique('guest-mesh-chat'));
    const after = await snapshot(sender.page);
    assertEncryptedDelta(before, after, 0);
    assert.equal(before.channelWrites.length, 2);
    assert.equal(after.channelWrites.length, 2);
    assert.ok(after.channelWrites.every((n, i) => n > before.channelWrites[i]),
      'guest chat did not traverse both distinct protected RTC channels');
  }
  const multi = fixtureData();
  await markers(a.page, multi.name, multi.marker);
  const before = await snapshot(a.page);
  const beforeDecline = await snapshot(c.page);
  const [download] = await Promise.all([b.page.waitForEvent('download'), expectDialog(b, t => t.includes(multi.name)),
    expectDialog(c, t => t.includes(multi.name), false), fileOffer(a, multi.name, multi.file)]);
  await exactDownload(download, multi.file, multi.name);
  assertEncryptedDelta(before, await snapshot(a.page), multi.file.length);
  assert.equal(c.downloads, 1, 'declining recipient received another recipient’s payload');
  assert.ok((await snapshot(c.page)).wire.receivedBytes - beforeDecline.wire.receivedBytes < 4096,
    'declining recipient still received a bulk transfer on its own RTC channel');
  assert.ok(c.joinedId, 'missing joined connection ID for visible moderation target');
  const kick = a.page.getByTestId('peer-verification').filter({ hasText: c.joinedId.slice(0, 8) }).getByTitle('Kick from session');
  d.audit.beginInvite();
  await kick.click();
  await c.page.waitForURL(d.origin + '/');
  await c.page.waitForFunction(() => {
    const s = window.__fullAppObservation.snapshot();
    return !s.livePCs && !s.locallyCapturing && s.workers.length >= 2 && s.workers.every(w => w.closed);
  });
  await Promise.all([waitCount(a.page, 1), waitCount(b.page, 1)]);
  await a.page.waitForFunction(old => location.href !== old, link);
  assert.deepEqual([a.rotations, b.rotations, c.rotations], [1, 0, 0],
    'only the host that actually invoked the kick may receive the replacement signaling token from the hub');
  const rotated = await inviteField(a.page).inputValue();
  const freshInvite = readInvite(rotated, d.origin), former = readInvite(link, d.origin);
  d.audit.remember(freshInvite);
  assert.ok(freshInvite.id === former.id && freshInvite.h === former.h && freshInvite.k !== former.k &&
    freshInvite.a !== former.a && rotated === a.page.url(), 'kick did not rotate both invitations under the same host pin');
  await b.page.waitForFunction(next => location.href === next, rotated);
  await join(c, link, { success: false });
  await c.page.getByText('Invalid or expired invitation', { exact: true }).waitFor();
  await noContent(c, 1);
  await chat(a, [b], unique('surviving-pair'));
  await button(c.page, 'Leave session').click();
  await c.page.waitForURL(d.origin + '/');
  await deniedPeer(c, changeCredential(rotated, 'a', former.a), 2, true, 1);
  await button(c.page, 'Leave session').click();
  await c.page.waitForURL(d.origin + '/');
  await join(c, rotated);
  await protectedMesh(a, b, c);
  check('guest-to-guest direct delivery, mixed consent, kick cleanup; retired k and superseded browser secret refused; rotated invite works');
  await a.page.getByTitle(/Lock session to prevent/).click();
  const guests = [b, c], drafts = guests.map(() => unique('after-host-leave'));
  await Promise.all(guests.map(e => e.page.getByText('This session is locked by the host').waitFor()));
  await chat(c, [a, b], unique('existing-members-while-locked'));
  await Promise.all(guests.map((e, i) => e.page.getByPlaceholder('Message. Enter to send.').fill(drafts[i])));
  await button(a.page, 'Leave session').click();
  await a.page.waitForURL(d.origin + '/');
  const stopped = await Promise.all(guests.map(async guest => {
    await waitCount(guest.page, 0);
    await guest.page.waitForFunction(() => {
      const s = window.__fullAppObservation.snapshot();
      return !s.livePCs && !s.channelWrites.length && s.workers.every(w => w.closed) && !s.locallyCapturing && !s.attachedReceivers;
    });
    await guest.page.getByText('Waiting for the original host', { exact: true }).waitFor();
    assert.equal(await guest.page.getByPlaceholder('Message. Enter to send.').count(), 0);
    return (await snapshot(guest.page)).wire;
  }));
  await Promise.all(guests.map(e => e.page.keyboard.press('Enter')));
  const retry = await d.peer('locked-return');
  await join(retry, rotated, { success: false });
  await retry.page.getByText(/locked.*prevented|Session is locked/i).first().waitFor();
  await noContent(retry);
  for (const [i, guest] of guests.entries()) {
    const s = await snapshot(guest.page);
    assert.equal(s.livePCs, 0, 'retry restored a connection without the host');
    assert.equal(s.wire.bytes, stopped[i].bytes, 'orphaned guest sent new content');
    assert.equal(s.wire.receivedBytes, stopped[i].receivedBytes, 'orphaned guest received new content');
    assert.equal(await guest.page.getByText(drafts[1 - i], { exact: true }).count(), 0);
  }
  check('locked room still served its existing mesh; host departure closed both guests, unsent drafts stayed private, and the rotated link could not restore trust');
}

async function lateContent(d, movie, kind) {
  const { a, b, link } = await twoPeers(d);
  let film;
  if (kind === 'watch') film = await startMovie(a, b, movie);
  else {
    await button(a.page, 'Start voice').click();
    await frame(a, b, 'mic');
    await presented(b.page, { mic440: true });
  }
  const c = await d.peer('late'), earlierWorkers = (await snapshot(a.page)).workers.length;
  if (kind === 'media') await c.page.addInitScript(() => {
    // A reliable data channel preserves order, but need not beat a SignalR media offer.
    const descriptor = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage');
    Object.defineProperty(RTCDataChannel.prototype, 'onmessage', { ...descriptor, set(callback) {
      if (!callback) return descriptor.set.call(this, callback);
      const delayed = event => setTimeout(() => {
        if (descriptor.get.call(this) === delayed) callback.call(this, event);
      }, 200);
      descriptor.set.call(this, delayed);
    } });
  });
  const beforeAdmission = async () => {
    await chat(a, [b], unique('before-late-member-admission'));
    await noContent(c);
    assert.equal(c.dialogs, 0);
    if (film) assert.equal(await c.page.getByText(film.name, { exact: true }).count(), 0);
  };
  if (film) {
    await Promise.all([expectDialog(c, t => t.includes('watch party') && t.includes(film.name)), join(c, link, { beforeAdmission })]);
    await movieReady(c.page, film.digest);
  } else {
    await join(c, link, { beforeAdmission });
    await frame(a, c, 'mic', earlierWorkers);
    await presented(c.page, { mic440: true });
  }
  await protectedMesh(a, b, c);
  check(`active ${kind === 'watch' ? 'forwarded movie' : 'microphone'} withheld before admission and delivered after automatic late join`);
}

async function capabilityFailure(d, kind) {
  const a = await d.peer('host'), b = await d.peer('guest', { [kind]: true });
  const link = await createRoom(a, d.origin);
  await b.page.goto(link);
  await b.page.getByText(/cannot protect|post-quantum.*could not|protected worker|not supported|could not start|WebAssembly|wasm|Content Security Policy|compilation/i).first().waitFor();
  if (kind === 'blockWorker') assert.ok(b.workerRequestsBlocked > 0, 'failure case did not actually block a worker load');
  if (kind === 'blockWasm') assert.ok(b.wasmPolicyApplied > 0, 'worker CSP was not applied');
  await noContent(b);
  assert.equal((await snapshot(b.page)).wire.tlsWrites, 0);
  check(`${{ blockWorker: 'real worker unavailable', blockWasm: 'worker CSP prohibits WASM', missingTransform: 'encoded transform absent' }[kind]}: visible refusal and no fallback content`);
}

function changeCredential(link, which, value) {
  const url = new URL(link), fields = new URLSearchParams(url.hash.slice(1));
  assert.ok(fields.get(which) !== value, 'wrong-credential control did not change the invite');
  fields.set(which, value);
  url.hash = fields.toString();
  return url.href;
}

async function deniedPeer(e, link, peerCount, tlsExpected, earlierDownloads = 0) {
  const result = await join(e, link);
  assert.equal(result.peers, peerCount, 'wrong browser credential did not exercise successful server admission to the occupied room');
  // A pending spinner or an unconnected browser is not evidence of refusal.
  await e.page.waitForFunction(tlsExpected => {
    const s = window.__fullAppObservation.snapshot();
    return s.wire.bytes > 0 && s.wire.receivedBytes > 0 &&
      s.workers.some(w => w.peer && w.closed && w.ready === tlsExpected);
  }, tlsExpected);
  // A bad h fails before TLS readiness. A bad a proves a different boundary:
  // the pinned TLS channel exists, but its bearer exchange never opens application sharing.
  await noContent(e, earlierDownloads, tlsExpected);
}

async function credentialFailure(d, which) {
  const { a, b, link } = await twoPeers(d);
  await button(b.page, 'Start voice').click();
  await frame(b, a, 'mic');
  await presented(a.page, { mic440: true });
  const c = await d.peer('wrong-credential');
  const wrong = changeCredential(link, which, randomBytes(32).toString(which === 'h' ? 'hex' : 'base64url'));
  await deniedPeer(c, wrong, 2, which === 'a');
  const hostText = unique('host-only-members'), guestText = unique('guest-only-members');
  await chat(a, [b], hostText);
  await chat(b, [a], guestText);
  const file = await accepted(b, a);
  for (const value of [hostText, guestText, file]) assert.equal(await c.page.getByText(value, { exact: true }).count(), 0);
  await noContent(c, 0, which === 'a');
  assert.equal(c.dialogs, 0);
  await presented(a.page, { mic440: true });
  await Promise.all([waitCount(a.page, 1), waitCount(b.page, 1)]);
  await button(c.page, 'Leave session').click();
  await c.page.waitForURL(d.origin + '/');
  await join(c, link);
  await protectedMesh(a, b, c);
  await presented(c.page, { mic440: true });
  await chat(b, [a, c], unique('corrected-invite'));
  check(`${which === 'h' ? 'wrong host pin' : 'wrong browser-only secret'}: valid k admitted; no guest or host content, media, file offer or authority; original link worked`);
}

async function teardown(d) {
  const { a, b, link } = await twoPeers(d);
  const text = unique('old-room');
  await chat(b, [a], text);
  const oldFile = await accepted(a, b);
  await button(a.page, 'Start camera').click();
  await presented(b.page, { greenCamera: true });
  const origin = await a.page.evaluate(() => performance.timeOrigin);
  const atLeave = await button(a.page, 'Leave session').evaluate(button => {
    button.click();
    const state = window.__fullAppObservation.snapshot();
    return { connections: state.livePCs, captures: state.locallyCapturing };
  });
  assert.deepEqual(atLeave, { connections: 0, captures: 0 }, 'leave must stop sharing in the click handler, without a round trip');
  await a.page.waitForURL(d.origin + '/');
  await a.page.waitForFunction(() => {
    const s = window.__fullAppObservation.snapshot();
    return s.livePCs === 0 && s.locallyCapturing === 0 && s.workers.length && s.workers.every(w => w.closed);
  });
  await waitCount(b.page, 0);
  const next = await createRoom(a, d.origin);
  const previous = readInvite(link, d.origin), fresh = readInvite(next, d.origin);
  assert.ok(['id', 'k', 'a', 'h'].every(key => fresh[key] !== previous[key]), 'new room reused an old identity or credential');
  assert.equal(await a.page.evaluate(() => performance.timeOrigin), origin, 'test did not exercise SPA teardown in the same document');
  await join(b, next);
  await protectedMesh(a, b);
  for (const e of [a, b]) {
    await e.page.getByText('No messages yet. Say hi.', { exact: true }).waitFor();
    assert.equal(await e.page.getByText(text, { exact: true }).count(), 0);
    assert.equal(await e.page.getByRole('heading', { name: oldFile }).count(), 0);
    assert.equal((await snapshot(e.page)).locallyCapturing, 0);
  }
  await chat(a, [b], unique('fresh-room-only'));
  const [homeAuth] = await Promise.all([
    b.page.waitForResponse(r => r.url() === `${d.origin}/api/auth/me` && r.request().method() === 'GET'),
    button(b.page, 'Leave session').click(),
  ]);
  assert.equal(homeAuth.status(), 401, 'leaving the room must return the anonymous guest to the protected home');
  await b.page.waitForURL(d.origin + '/');
  await b.page.getByRole('heading', { name: 'Authentication required' }).waitFor();
  await waitCount(a.page, 0);
  const earlierDownloads = b.downloads;
  // The new room's real routing key is valid. Only its browser credential is stale.
  await deniedPeer(b, changeCredential(next, 'a', previous.a), 1, true, earlierDownloads);
  assert.equal(await confirmed(a.page).count() + await confirmed(b.page).count(), 0);
  assert.equal((await snapshot(a.page)).workers.filter(w => !w.closed && w.ready).length, 0);
  check('same-document leave stopped capture, workers and PCs; new identities and empty chat/transfers; previous room credential refused');
}

async function identityRecovery(d) {
  const host = await d.peer('host'), guest = await d.peer('guest');
  for (const [endpoint, type] of [[host, 'answer'], [guest, 'offer']]) {
    await endpoint.page.addInitScript(type => {
      const apply = RTCPeerConnection.prototype.setLocalDescription;
      window.fixtureMissingIdentity = 0;
      RTCPeerConnection.prototype.setLocalDescription = function (description) {
        if (description?.type === type && !this.localDescription && !window.fixtureMissingIdentity) {
          window.fixtureMissingIdentity++;
          return Promise.reject(new DOMException('Fingerprint provided but no identity available.', 'OperationError'));
        }
        return apply.call(this, description);
      };
    }, type);
  }
  const link = await createRoom(host, d.origin);
  await join(guest, link);
  await protectedMesh(host, guest);
  for (const e of [host, guest]) assert.equal(await e.page.evaluate(() => window.fixtureMissingIdentity), 1);
  await chat(host, [guest], unique('fresh-data-transport'));
  await chat(guest, [host], unique('fresh-data-reply'));
  check('both first native descriptions failed; replacement transports admitted the intended peer and delivered protected chat');
}

export const journeys = {
  'identity-recovery': identityRecovery,
  admission, delivery, reconnect, media, watch, mesh, 'watch-unplayable': unplayableMovie,
  'late-media': (d, movie) => lateContent(d, movie, 'media'),
  'late-watch': (d, movie) => lateContent(d, movie, 'watch'),
  'missing-transform': d => capabilityFailure(d, 'missingTransform'),
  'blocked-worker': d => capabilityFailure(d, 'blockWorker'),
  'blocked-wasm': d => capabilityFailure(d, 'blockWasm'),
  'wrong-pin': d => credentialFailure(d, 'h'),
  'wrong-secret': d => credentialFailure(d, 'a'),
  teardown,
};
