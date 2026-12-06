import { describe, it, expect, beforeEach, vi } from 'vitest';
import { multiPeerWebRTCService } from './MultiPeerWebRTCService';

// Stub the signaling service so we don't try to dial a real SignalR hub.
// Each test re-mocks the relevant outbound method.
vi.mock('./SignalingService', async importOriginal => ({
  ...await importOriginal<typeof import('./SignalingService')>(),
  signalingService: {
    sendOfferTo: vi.fn().mockResolvedValue(undefined),
    sendAnswerTo: vi.fn().mockResolvedValue(undefined),
    sendIceCandidateTo: vi.fn().mockResolvedValue(undefined),
    reportConnectionEstablished: vi.fn().mockResolvedValue(undefined),
    reportConnectionClosed: vi.fn().mockResolvedValue(undefined),
  },
}));

// Helper: produce a minimal SDP with a known fingerprint string. The
// fingerprint regex in the service is `^a=fingerprint:(\S+)\s+(\S+)`, so
// we need exactly that line shape.
function sdpWithFingerprint(fp: string): string {
  return [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=-',
    `a=fingerprint:sha-256 ${fp}`,
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    '',
  ].join('\r\n');
}

const FP_GENUINE = Array(32).fill('AB').join(':');
const FP_ATTACKER = Array(32).fill('CC').join(':');

describe('MultiPeerWebRTCService perfect-negotiation', () => {
  beforeEach(async () => {
    multiPeerWebRTCService.closeAllConnections();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]')));
    vi.stubGlobal('Worker', class { terminate() {} });
    vi.stubGlobal('RTCRtpScriptTransform', class {});
    await multiPeerWebRTCService.initialize('test-room');
    multiPeerWebRTCService.setLocalConnectionId('local');
    multiPeerWebRTCService.setRoomAuthority(
      { pin: 'a'.repeat(64), certificate: new Uint8Array(1), privateKey: new Uint8Array(1) },
      { hostPin: 'b'.repeat(64), bearer: 'A'.repeat(43), admission: 'k'.repeat(22) }, false, 'remote-host', false,
    );
  });

  it('assigns polite-peer role by lexicographic comparison of connection IDs', () => {
    // Local id 'aaa' vs peer 'zzz' → local is lower → local is polite.
    multiPeerWebRTCService.setLocalConnectionId('aaa');
    multiPeerWebRTCService.createPeerConnection('zzz');
    // We don't have a public getter for `polite`, but glare behavior
    // exercises it. See the glare test below.
    expect(multiPeerWebRTCService.isPeerConnected('zzz')).toBe(false);
  });
  it('keeps admissions paused for a stalled kick and refuses a reply after the host lifecycle changes', () => {
    const host = { pin: 'a'.repeat(64), certificate: new Uint8Array(1), privateKey: new Uint8Array(1) };
    const invite = { hostPin: host.pin, admission: 'k'.repeat(22), bearer: 'A'.repeat(43) };
    multiPeerWebRTCService.setLocalConnectionId('host');
    multiPeerWebRTCService.setRoomAuthority(host, invite, true, 'host', false);
    const updated = vi.fn();
    const off = multiPeerWebRTCService.on('onInviteUpdated', updated);
    try {
      const complete = multiPeerWebRTCService.beginKick('departing');
      expect(() => multiPeerWebRTCService.beginKick('different')).toThrow('pending');
      expect(() => complete(invite.admission)).toThrow('not confirmed');
      expect(updated).not.toHaveBeenCalled();
      multiPeerWebRTCService.resetRoom();
      expect(() => complete('n'.repeat(22))).toThrow('not confirmed');
      expect(updated).not.toHaveBeenCalled();
    } finally { off(); }
  });

  it('checkFingerprintInvariant fires onFingerprintInvariantViolated when remote SDP fingerprint changes after pin', async () => {
    multiPeerWebRTCService.setLocalConnectionId('me');
    multiPeerWebRTCService.createPeerConnection('peer1');

    const violations: { peerId: string; expected: string; got: string }[] = [];
    multiPeerWebRTCService.on('onFingerprintInvariantViolated', (peerId, expected, got) => {
      violations.push({ peerId, expected, got });
    });

    // Simulate verification: handle an offer with the genuine fingerprint, then pin it.
    await multiPeerWebRTCService.handleOffer('peer1', sdpWithFingerprint(FP_GENUINE));
    expect(multiPeerWebRTCService.getRemoteFingerprint('peer1'))
      .toBe(`sha-256 ${FP_GENUINE.toLowerCase()}`);
    multiPeerWebRTCService.pinRemoteFingerprint('peer1', `sha-256 ${FP_GENUINE.toLowerCase()}`);

    // No violations yet.
    expect(violations).toHaveLength(0);

    // Now an attacker (or a buggy renegotiation) sends a new offer with a
    // different fingerprint. The service must catch it.
    await multiPeerWebRTCService.handleOffer('peer1', sdpWithFingerprint(FP_ATTACKER));

    expect(violations).toHaveLength(1);
    expect(violations[0].peerId).toBe('peer1');
    expect(violations[0].expected).toBe(`sha-256 ${FP_GENUINE.toLowerCase()}`);
    expect(violations[0].got).toBe(`sha-256 ${FP_ATTACKER.toLowerCase()}`);

    // Connection should have been closed by the invariant check.
    expect(multiPeerWebRTCService.isPeerConnected('peer1')).toBe(false);
  });

  it('checkFingerprintInvariant does NOT fire on legitimate renegotiation with the same fingerprint', async () => {
    multiPeerWebRTCService.setLocalConnectionId('me');
    multiPeerWebRTCService.createPeerConnection('peer1');

    const violations: unknown[] = [];
    multiPeerWebRTCService.on('onFingerprintInvariantViolated', (...args) => {
      violations.push(args);
    });

    await multiPeerWebRTCService.handleOffer('peer1', sdpWithFingerprint(FP_GENUINE));
    multiPeerWebRTCService.pinRemoteFingerprint('peer1', `sha-256 ${FP_GENUINE.toLowerCase()}`);

    // Legitimate renegotiation: same fingerprint, different SDP body.
    const renegotiatedSdp = sdpWithFingerprint(FP_GENUINE) + 'a=different-body\r\n';
    await multiPeerWebRTCService.handleOffer('peer1', renegotiatedSdp);

    expect(violations).toHaveLength(0);
  });

  it('unsubscribes only the listener that owns the disposer', async () => {
    multiPeerWebRTCService.setLocalConnectionId('me');
    const serviceViolations: string[] = [];
    const pageViolations: string[] = [];
    const unsubscribeService = multiPeerWebRTCService.on(
      'onFingerprintInvariantViolated',
      (peerId) => serviceViolations.push(peerId),
    );
    const unsubscribePage = multiPeerWebRTCService.on(
      'onFingerprintInvariantViolated',
      (peerId) => pageViolations.push(peerId),
    );

    const triggerViolation = async (peerId: string) => {
      multiPeerWebRTCService.createPeerConnection(peerId);
      await multiPeerWebRTCService.handleOffer(peerId, sdpWithFingerprint(FP_GENUINE));
      multiPeerWebRTCService.pinRemoteFingerprint(
        peerId,
        `sha-256 ${FP_GENUINE.toLowerCase()}`,
      );
      await multiPeerWebRTCService.handleOffer(peerId, sdpWithFingerprint(FP_ATTACKER));
    };

    await triggerViolation('first-room-peer');
    unsubscribePage();
    await triggerViolation('second-room-peer');
    unsubscribeService();

    expect(serviceViolations).toEqual(['first-room-peer', 'second-room-peer']);
    expect(pageViolations).toEqual(['first-room-peer']);
  });

  it('finishes answering a remote offer before a local negotiation can make its own offer', async () => {
    const pc = multiPeerWebRTCService.createPeerConnection('remote-host');
    const setRemote = pc.setRemoteDescription.bind(pc);
    let resume = () => {};
    const pending = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(pc, 'setRemoteDescription').mockImplementation(async description => {
      await setRemote(description);
      await pending;
    });

    const local = vi.spyOn(pc, 'setLocalDescription');
    const { signalingService } = await import('./SignalingService');
    vi.mocked(signalingService.sendAnswerTo).mockClear();
    vi.mocked(signalingService.sendOfferTo).mockClear();
    const answering = multiPeerWebRTCService.handleOffer('remote-host', sdpWithFingerprint(FP_GENUINE));
    await vi.waitFor(() => expect(pc.signalingState).toBe('have-remote-offer'));
    const negotiating = pc.onnegotiationneeded?.call(pc, new Event('negotiationneeded'));
    await Promise.resolve();
    expect(local).not.toHaveBeenCalled();
    resume();
    await Promise.all([answering, negotiating]);
    expect(signalingService.sendAnswerTo).toHaveBeenCalledExactlyOnceWith('remote-host', 'mock-sdp-answer');
    expect(signalingService.sendOfferTo).toHaveBeenCalledExactlyOnceWith('remote-host', 'mock-sdp-offer');
  });

  it.each(['offer', 'answer'] as const)('applies the browser-generated %s before signaling it', async type => {
    const pc = multiPeerWebRTCService.createPeerConnection('remote-host');
    const apply = pc.setLocalDescription.bind(pc);
    vi.spyOn(pc, 'setLocalDescription').mockImplementation(description => {
      if (!description?.sdp) return Promise.reject(new DOMException('Fingerprint provided but no identity available.', 'OperationError'));
      return apply(description);
    });
    const { signalingService } = await import('./SignalingService');
    const signal = type === 'offer' ? signalingService.sendOfferTo : signalingService.sendAnswerTo;
    vi.mocked(signal).mockClear();
    if (type === 'offer') await pc.onnegotiationneeded?.call(pc, new Event('negotiationneeded'));
    else await multiPeerWebRTCService.handleOffer('remote-host', sdpWithFingerprint(FP_GENUINE));
    expect(signal).toHaveBeenCalledExactlyOnceWith('remote-host', `mock-sdp-${type}`);
  });

  it('rejects an initial media offer instead of creating an unadmitted receiver', async () => {
    const pc = multiPeerWebRTCService.createPeerConnection('remote-host');
    const apply = vi.spyOn(pc, 'setRemoteDescription');
    await multiPeerWebRTCService.handleOffer('remote-host',
      sdpWithFingerprint(FP_GENUINE) + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n');
    expect(apply).not.toHaveBeenCalled();
    expect(pc.signalingState).toBe('closed');
  });

  it('replays the first data offer and buffered ICE on a fresh transport after a missing local identity', async () => {
    const first = multiPeerWebRTCService.createPeerConnection('remote-host');
    const nativeError = new DOMException('Fingerprint provided but no identity available.', 'OperationError');
    vi.spyOn(first, 'setLocalDescription').mockRejectedValueOnce(nativeError);
    const ice = vi.spyOn(RTCPeerConnection.prototype, 'addIceCandidate');
    const certificate = vi.spyOn(RTCPeerConnection, 'generateCertificate');
    const { signalingService } = await import('./SignalingService');
    vi.mocked(signalingService.sendAnswerTo).mockClear();
    try {
      await multiPeerWebRTCService.handleIceCandidate('remote-host', 'fixture-candidate', '0', 0);
      await multiPeerWebRTCService.handleOffer('remote-host', sdpWithFingerprint(FP_GENUINE));
      expect(first.signalingState).toBe('closed');
      expect(certificate).toHaveBeenCalledOnce();
      expect(ice).toHaveBeenCalledOnce();
      expect(ice.mock.contexts[0]).not.toBe(first);
      expect(signalingService.sendAnswerTo).toHaveBeenCalledExactlyOnceWith('remote-host', 'mock-sdp-answer');
    } finally { ice.mockRestore(); certificate.mockRestore(); }
  });

  it('does not revive a room left while a replacement certificate was pending', async () => {
    const pc = multiPeerWebRTCService.createPeerConnection('remote-host');
    vi.spyOn(pc, 'setLocalDescription').mockRejectedValue(new DOMException('Fingerprint provided but no identity available.', 'OperationError'));
    let resolveCertificate!: (value: RTCCertificate) => void;
    const cert = vi.spyOn(RTCPeerConnection, 'generateCertificate')
      .mockImplementation(() => new Promise(resolve => { resolveCertificate = resolve; }));
    const { signalingService } = await import('./SignalingService');
    vi.mocked(signalingService.sendAnswerTo).mockClear();
    try {
      const handled = multiPeerWebRTCService.handleOffer('remote-host', sdpWithFingerprint(FP_GENUINE));
      await vi.waitFor(() => expect(cert).toHaveBeenCalledOnce());
      multiPeerWebRTCService.resetRoom();
      resolveCertificate({ expires: Date.now() + 60000, getFingerprints: () => [] });
      await handled;
      expect(signalingService.sendAnswerTo).not.toHaveBeenCalled();
      expect(multiPeerWebRTCService.getOpenChannels()).toEqual([]);
    } finally { cert.mockRestore(); }
  });

  it.each([
    ['Fingerprint provided but no identity available.', 2],
    ['Certificate fingerprint does not match identity.', 1],
  ])('closes on %s without ever publishing a failed answer', async (message, attempts) => {
    const apply = vi.spyOn(RTCPeerConnection.prototype, 'setLocalDescription')
      .mockRejectedValue(new DOMException(message, 'OperationError'));
    const error = vi.fn();
    const off = multiPeerWebRTCService.on('onError', error);
    const { signalingService } = await import('./SignalingService');
    vi.mocked(signalingService.sendAnswerTo).mockClear();
    try {
      await multiPeerWebRTCService.handleOffer('remote-host', sdpWithFingerprint(FP_GENUINE));
      expect(apply).toHaveBeenCalledTimes(attempts);
      expect(error).toHaveBeenCalledOnce();
      expect(signalingService.sendAnswerTo).not.toHaveBeenCalled();
      expect(multiPeerWebRTCService.isDataChannelOpen('remote-host')).toBe(false);
    } finally { apply.mockRestore(); off(); }
  });

  it('handleOffer ignores incoming offer when impolite peer is mid-offer (glare)', async () => {
    // 'me' > 'peer-aaa' lexicographically → local is impolite, peer is polite.
    // Wait: lexicographic — 'm' < 'p', so 'me' < 'peer-aaa'.
    // Use ids that make us impolite: 'zzz' vs 'aaa' → local 'zzz' is impolite.
    multiPeerWebRTCService.setLocalConnectionId('zzz');
    multiPeerWebRTCService.createPeerConnection('aaa');

    // Drive the connection into 'have-local-offer' state by simulating
    // a local offer: connectToPeer creates the data channel, which fires
    // negotiationneeded, which calls setLocalDescription, putting us in
    // 'have-local-offer'.
    await multiPeerWebRTCService.connectToPeer('aaa');
    // Wait a microtask cycle for the queued negotiationneeded to run.
    await new Promise((r) => setTimeout(r, 0));

    // Peer sends us an offer concurrently → glare. As impolite peer, we
    // should ignore it (no answer sent). We assert by checking that no
    // sendAnswerTo call was made for this peer.
    const { signalingService } = await import('./SignalingService');
    const sendAnswerTo = signalingService.sendAnswerTo as unknown as ReturnType<typeof vi.fn>;
    sendAnswerTo.mockClear();

    await multiPeerWebRTCService.handleOffer('aaa', sdpWithFingerprint(FP_GENUINE));
    expect(sendAnswerTo).not.toHaveBeenCalled();
  });

  it('handleOffer accepts and answers when polite peer is mid-offer (glare)', async () => {
    // Local 'aaa' < peer 'zzz' → local is polite.
    multiPeerWebRTCService.setLocalConnectionId('aaa');
    multiPeerWebRTCService.createPeerConnection('zzz');

    await multiPeerWebRTCService.connectToPeer('zzz');
    await new Promise((r) => setTimeout(r, 0));

    const { signalingService } = await import('./SignalingService');
    const sendAnswerTo = signalingService.sendAnswerTo as unknown as ReturnType<typeof vi.fn>;
    sendAnswerTo.mockClear();

    // Polite peer rolls back their own offer and answers the incoming one.
    await multiPeerWebRTCService.handleOffer('zzz', sdpWithFingerprint(FP_GENUINE));
    expect(sendAnswerTo).toHaveBeenCalledWith('zzz', expect.any(String));
  });
});
