// Installed only in a fresh Playwright context. Do not import this in the app.
export function observeBrowser({ missingTransform }) {
  if (missingTransform) Reflect.deleteProperty(window, 'RTCRtpScriptTransform');
  // Exercise the ordinary browser-download path without opening a native save dialog.
  Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: undefined });
  // The admin UI consumes only POST status. Drain a clone so Chromium finishes
  // the actual HTTP response before the persisted-reload check evicts it.
  const fetch = window.fetch.bind(window);
  window.fetch = (...args) => {
    const result = fetch(...args);
    if (args[1]?.method === 'POST' && typeof args[0] === 'string' && /^\/api\/admin\/users\/\d+$/.test(args[0])) {
      void result.then(response => response.clone().arrayBuffer()).catch(() => {});
    }
    return result;
  };

  const workers = [], connections = [], elements = new Set(), sources = [], rtcErrors = [];
  let prematurePlayback = 0, manualUi = false, everJoined = false;
  const inspectUi = (node, parent) => {
    if (!(node instanceof Element)) return;
    const card = '[data-testid="peer-verification"]';
    const marker = '[data-testid="peer-confirmed"]';
    if (node.matches(marker) || node.querySelector(marker)) everJoined = true;
    const controls = 'textarea,input:not([type]):not([readonly]),input[type=text]:not([readonly])';
    const manual = el => el.matches(controls) || el.querySelector(controls) ||
      /confirm peer|copy my code|other person[’']s code/i.test(el.textContent);
    if (!manualUi && ((node.closest(card) || parent?.closest(card)) && manual(node) ||
        [...node.querySelectorAll(card)].some(manual))) {
      manualUi = true;
      // This fixed sentinel survives cross-document navigation in the test driver.
      console.debug('full-app:manual-verification-ui');
    }
  };
  new MutationObserver(changes => {
    for (const change of changes) {
      const parent = change.target instanceof Element ? change.target : change.target.parentElement;
      if (parent?.closest('[data-testid="peer-verification"]')) inspectUi(parent);
      for (const node of change.addedNodes) inspectUi(node.nodeType === Node.TEXT_NODE ? node.parentElement : node, parent);
    }
  }).observe(document, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-testid'] });
  const storage = {};
  for (const op of ['estimate', 'persist', 'getDirectory']) {
    const native = navigator.storage?.[op];
    if (!native) continue;
    const calls = storage[op] = { calls: 0, resolved: 0, rejected: 0 };
    navigator.storage[op] = function (...args) {
      calls.calls++;
      const result = native.apply(this, args);
      result.then(() => calls.resolved++, () => calls.rejected++);
      return result;
    };
  }
  const wire = { bytes: 0, receivedBytes: 0, tlsWrites: 0, otherWrites: 0, textWrites: 0, wrongLabel: 0, markerSeen: false };
  const needles = [], tails = new WeakMap();
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(url, ...rest) {
      super(url, ...rest);
      if (new URL(url, location.href).pathname !== '/pq-v2/worker.js') return;
      const data = { peer: false, closed: false, ready: false, profile: null, media: [], failed: false, messages: 0, grants: 0 };
      workers.push(data);
      const post = this.postMessage.bind(this);
      this.postMessage = (envelope, ...args) => {
        // Distinguish a pair's worker from the one-shot room credential generator.
        // Never inspect an identity request's value (it contains private key material).
        if (envelope?.op === 'identity') data.peer = true;
        return post(envelope, ...args);
      };
      this.addEventListener('message', ({ data: msg }) => {
        // Never retain certificates, decrypted records, exporter material, or encoded frames.
        if (msg?.event === 'ready' || msg?.event === 'profile') {
          if (msg.event === 'ready') data.ready = true;
          const v = msg.value;
          if (v?.protocol) data.profile = { protocol: v.protocol, group: v.group, cipher: v.cipher,
            signature: v.signature, sframe: v.sframe };
        } else if (msg?.event === 'media') {
          const { direction, source, keyId, inputBytes, outputBytes } = msg.value;
          data.media.push({ direction, source, keyId, inputBytes, outputBytes });
        } else if (msg?.event === 'failure') data.failed = true;
        else if (msg?.event === 'message') {
          // Admission control inside TLS is not a file/chat record. Receiving
          // a grant or member roster while denied is itself a failure.
          const value = msg.value;
          if (value?.kind === 'data' && typeof value.data === 'string' && value.data.startsWith('\x1esendie/invite/v3:')) {
            if (/^\x1esendie\/invite\/v3:\["(?:accepted|roster)"/.test(value.data)) data.grants++;
          } else data.messages++;
        }
      });
      const terminate = this.terminate.bind(this);
      this.terminate = () => { data.closed = true; terminate(); };
    }
  };
  const channels = new Map();
  const observeIncoming = dc => {
    channels.set(dc, { tlsWrites: 0 });
    dc.addEventListener('message', ({ data }) => {
      wire.receivedBytes += typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength ?? data.size;
    });
  };
  const createChannel = RTCPeerConnection.prototype.createDataChannel;
  RTCPeerConnection.prototype.createDataChannel = function (...args) {
    const dc = createChannel.apply(this, args);
    observeIncoming(dc);
    return dc;
  };
  window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
    construct(target, args, subclass) {
      const pc = Reflect.construct(target, args, subclass);
      pc.addEventListener('datachannel', ({ channel }) => observeIncoming(channel));
      connections.push(pc);
      return pc;
    },
  });
  for (const [proto, ops] of [[RTCPeerConnection.prototype, ['setLocalDescription', 'setRemoteDescription']],
    [RTCRtpSender.prototype, ['replaceTrack']]]) {
    for (const op of ops) {
      const fn = proto[op];
      proto[op] = function (...args) {
        const result = fn.apply(this, args);
        result.catch(err => {
          if (rtcErrors.length >= 10) return;
          const detail = { op, name: err.name, detail: err.errorDetail, state: this.signalingState };
          if (op === 'setLocalDescription') {
            const vocabulary = new Set(('failed to execute setlocaldescription on rtcpeerconnection set local offer answer sdp ' +
              'session error code description failed to generate certificate fingerprint does not match identity invalid null ' +
              'could not create channels content media section mid bundle transport unable to push down dtls role ssl ' +
              'sctp data negotiated port already exists ice credentials have remote offer wrong state error occurred ' +
              'in internal the requested operation transport parameters making set up is not ready transport name ' +
              'missing mismatch channel found description order m lines setup collision signaling state or missing ' +
              'invalid parameter no certificate was available empty invalid sctp srtp rtcp mux rtp handshake sslclient').split(' '));
            detail.reason = (err.message.toLowerCase().match(/[a-z]+/g) ?? []).slice(0, 85)
              .map(word => vocabulary.has(word) ? word : '?').join(' ');
            detail.descriptions = [this.localDescription?.type, this.remoteDescription?.type];
          }
          if (op === 'setRemoteDescription' && typeof args[0]?.sdp === 'string') {
            // Only public codec identifiers/numbers, never retain SDP, ICE credentials or track IDs.
            detail.videoCodecs = args[0].sdp.split(/(?=^m=)/m).filter(s => s.startsWith('m=video ')).map(section => ({
              payloads: section.split('\r\n')[0].split(' ').slice(3).filter(n => /^\d+$/.test(n)),
              names: [...section.matchAll(/^a=rtpmap:(\d+)\s+([A-Za-z0-9-]+)\/(\d+)/gm)].map(m => `${m[1]}:${m[2]}/${m[3]}`),
              fmtp: [...section.matchAll(/^a=fmtp:(\d+)\s+(.+)$/gm)].map(m => ({ payload: m[1], apt: /(?:^|[;\s])apt=(\d+)/.exec(m[2])?.[1] })),
              feedbackPayloads: [...new Set([...section.matchAll(/^a=rtcp-fb:(\d+)/gm)].map(m => m[1]))],
            }));
          }
          rtcErrors.push(detail);
        });
        return result;
      };
    }
  }
  const encoder = new TextEncoder();
  const send = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (payload) {
    const result = send.call(this, payload);
    if (this.label !== 'sendie/room/v3') wire.wrongLabel++;
    if (typeof payload === 'string') wire.textWrites++;
    const bytes = typeof payload === 'string' ? encoder.encode(payload)
      : ArrayBuffer.isView(payload) ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
      : payload instanceof ArrayBuffer ? new Uint8Array(payload) : null;
    if (!bytes) { wire.otherWrites++; return result; }
    wire.bytes += bytes.length;
    if (bytes.length >= 5 && bytes[0] === 23 && bytes[1] === 3 && bytes[2] === 3) {
      wire.tlsWrites++;
      const channel = channels.get(this);
      if (channel) channel.tlsWrites++;
    } else wire.otherWrites++;
    if (needles.length) {
      const tail = tails.get(this) ?? new Uint8Array();
      const buffer = new Uint8Array(tail.length + bytes.length);
      buffer.set(tail); buffer.set(bytes, tail.length);
      for (const n of needles) {
        for (let i = buffer.indexOf(n[0]); i >= 0 && i + n.length <= buffer.length; i = buffer.indexOf(n[0], i + 1)) {
          if (n.every((v, j) => buffer[i + j] === v)) { wire.markerSeen = true; break; }
        }
      }
      tails.set(this, buffer.slice(-Math.max(...needles.map(n => n.length - 1))));
    }
    return result;
  };

  // Only the capture devices are synthetic. Their tracks still go through
  // the product's real senders, receiver mapping, codecs, workers and decoders.
  const devices = navigator.mediaDevices;
  const device = (kind, deviceId, label) => ({ kind, deviceId, groupId: 'synthetic', label });
  devices.enumerateDevices = async () => [device('audioinput', 'mic', 'Synthetic mic'),
    device('videoinput', 'green', 'Synthetic green camera'), device('videoinput', 'blue', 'Synthetic blue camera')];
  const supported = devices.getSupportedConstraints.bind(devices);
  devices.getSupportedConstraints = () => ({ ...supported(), systemAudio: true });
  function animatedVideo(color, w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    let n = 0;
    const draw = () => {
      ctx.fillStyle = color; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = 'white'; ctx.fillRect((++n * 7) % w, h - 15, 12, 12);
    };
    draw();
    const stream = canvas.captureStream(10);
    const tick = setInterval(draw, 90);
    sources.push({ track: stream.getVideoTracks()[0], close: () => clearInterval(tick) });
    return stream;
  }
  async function tone(hz) {
    const ctx = new AudioContext();
    const oscillator = ctx.createOscillator(), gain = ctx.createGain();
    const out = ctx.createMediaStreamDestination();
    gain.gain.value = 0.2;
    oscillator.frequency.value = hz;
    oscillator.connect(gain).connect(out); oscillator.start();
    await ctx.resume();
    sources.push({ track: out.stream.getAudioTracks()[0], close: () => { oscillator.stop(); void ctx.close(); } });
    return out.stream.getAudioTracks()[0];
  }
  devices.getUserMedia = async ({ audio, video }) => {
    const id = video?.deviceId;
    const stream = video ? animatedVideo((id?.ideal ?? id?.exact ?? id) === 'blue' ? '#1010df' : '#10cf10', 240, 160)
      : new MediaStream();
    if (audio) stream.addTrack(await tone(440));
    return stream;
  };
  devices.getDisplayMedia = async ({ audio }) => {
    const stream = animatedVideo('#df1010', 320, 180);
    if (audio) stream.addTrack(await tone(880));
    return stream;
  };
  // stop() does not dispatch 'ended' on a local MediaStreamTrack.
  setInterval(() => {
    for (let i = sources.length - 1; i >= 0; i--) {
      if (sources[i].track.readyState === 'ended') sources.splice(i, 1)[0].close();
    }
  }, 250);
  const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
  Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { ...src, set(stream) {
    src.set.call(this, stream);
    if (stream) elements.add(this); else elements.delete(this);
    if (stream instanceof MediaStream && !this.title.startsWith('Self preview')) {
      const screen = [...(this.parentElement?.querySelectorAll('span') ?? [])].some(s => s.textContent === 'screen');
      for (const track of stream.getTracks()) {
        const source = track.kind === 'audio' ? (screen ? 'screen-audio' : 'mic') : (screen ? 'screen' : 'camera');
        if (!workers.some(w => w.ready && !w.closed && w.media.some(f => f.direction === 'receive' && f.source === source))) {
          prematurePlayback++;
        }
      }
    }
  } });
  const analyzers = new WeakMap();
  let audioContext;
  function hasTone(el, expected) {
    const tracks = el.srcObject?.getAudioTracks();
    if (tracks?.length !== 1 || tracks[0].readyState !== 'live') return false;
    const track = tracks[0];
    if (!analyzers.has(track)) {
      audioContext ??= new AudioContext();
      void audioContext.resume();
      const node = audioContext.createMediaStreamSource(new MediaStream([track]));
      const analyser = audioContext.createAnalyser(), muted = audioContext.createGain();
      analyser.fftSize = 2048; muted.gain.value = 0;
      node.connect(analyser).connect(muted).connect(audioContext.destination);
      analyzers.set(track, analyser);
    }
    const a = analyzers.get(track), bins = new Float32Array(a.frequencyBinCount);
    a.getFloatFrequencyData(bins);
    const peak = Math.max(...bins);
    return peak > -65 && Math.abs(bins.indexOf(peak) * audioContext.sampleRate / a.fftSize - expected) < 45;
  }
  function colorMatches(video, color) {
    if (!video || video.paused || !video.videoWidth || video.readyState < 2) return false;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, 1, 1);
    const rgb = ctx.getImageData(0, 0, 1, 1).data;
    return rgb[color] > 100 && [0, 1, 2].every(i => i === color || rgb[i] < rgb[color] / 2);
  }
  function presented() {
    const remote = [...document.querySelectorAll('video')].filter(v => v.srcObject && !v.title.startsWith('Self preview'));
    const isScreen = v => [...v.parentElement.querySelectorAll('span')].some(s => s.textContent === 'screen');
    const screen = remote.find(isScreen), camera = remote.find(v => !isScreen(v));
    const voices = [...elements].filter(e => e.tagName === 'AUDIO' && e.srcObject);
    return {
      screens: remote.filter(isScreen).length, cameras: remote.filter(v => !isScreen(v)).length,
      greenCamera: colorMatches(camera, 1), blueCamera: colorMatches(camera, 2), redScreen: colorMatches(screen, 0),
      mic440: voices.some(e => hasTone(e, 440)), screen880: !!screen && hasTone(screen, 880),
      screenInVoice: voices.some(e => hasTone(e, 880)), micInScreen: !!screen && hasTone(screen, 440),
    };
  }
  const blobs = new Map(), create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = blob => {
    const url = create(blob);
    if (blob instanceof File && blob.name.startsWith('full-app-movie-')) blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = url => { blobs.delete(url); return revoke(url); };
  Object.defineProperty(window, '__fullAppObservation', { value: {
    // Only classifications and counts escape the browser, never samples or public identities.
    presented, addMarkers: values => values.forEach(v => needles.push(typeof v === 'string' ? encoder.encode(v) : Uint8Array.from(v))),
    snapshot: () => ({ wire: { ...wire }, workers, storage, rtcErrors, prematurePlayback, everJoined, manualUi,
      channelWrites: [...channels].filter(([dc]) => dc.readyState === 'open').map(([, c]) => c.tlsWrites),
      livePCs: connections.filter(pc => pc.connectionState !== 'closed').length,
      locallyCapturing: sources.filter(s => s.track.readyState === 'live').length,
      attachedReceivers: [...elements].filter(e => e.srcObject && !e.title.startsWith('Self preview')).length }),
    rtpCounters: async () => Promise.all(connections.filter(pc => pc.connectionState !== 'closed').map(async pc => ({
      transceivers: pc.getTransceivers().map(t => ({ mid: t.mid, direction: t.currentDirection,
        tx: !!t.sender.track, txTransform: !!t.sender.transform, rxTransform: !!t.receiver.transform })),
      rtp: [...(await pc.getStats()).values()].filter(s => /^(?:inbound|outbound)-rtp$/.test(s.type)).map(s => ({
        type: s.type, kind: s.kind, mid: s.mid, packets: s.packetsReceived ?? s.packetsSent,
        bytes: s.bytesReceived ?? s.bytesSent, frames: s.framesDecoded ?? s.framesEncoded, samples: s.totalSamplesReceived,
      })),
    }))),
    movieMatches: async expected => {
      const video = document.querySelector('video[src^="blob:"]');
      const blob = blobs.get(video?.currentSrc);
      if (!blob) return false;
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('') === expected;
    },
  } });
}
