import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterRoom } from './roomSession';
import { multiPeerFileTransferService, multiPeerWebRTCService, signalingService } from './index';
import type { SignalingEvents } from './SignalingService';
import { useAppStore } from '../stores/appStore';

vi.mock('./roomCredential', () => ({
  createRoomCredential: async () => ({ pin: '0'.repeat(64), certificate: new Uint8Array(1), privateKey: new Uint8Array(32) }),
}));

describe('room actions across interruption and disposal', () => {
  beforeEach(() => {
    vi.stubGlobal('RTCRtpScriptTransform', class {});
    vi.spyOn(multiPeerWebRTCService, 'initialize').mockResolvedValue();
    vi.spyOn(signalingService, 'connect').mockResolvedValue();
    vi.spyOn(signalingService, 'disconnect').mockResolvedValue();
    vi.spyOn(signalingService, 'getLocalConnectionId').mockReturnValue('guest');
    vi.spyOn(signalingService, 'joinSession').mockResolvedValue({ protocolVersion: 3, success: true, isHost: false,
      isInitiator: false, existingPeers: [], hostConnectionId: 'host', maxPeers: 10, isLocked: true,
      isHostOnlySending: false, absoluteExpiresAt: new Date(Date.now() + 3600000).toISOString() });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('keeps a newer host lock when the previous unlock finishes late', async () => {
    const room = enterRoom('test-room', { admission: 'a', bearer: 'b', hostPin: 'c' },
      { setInvite: vi.fn(), onKicked: vi.fn(), setRotationNotice: vi.fn() });
    try {
      await vi.waitFor(() => expect(useAppStore.getState().connection.isLocked).toBe(true));
      let finishUnlock = () => {};
      vi.spyOn(signalingService, 'unlockSession').mockImplementation(() => new Promise(resolve => {
        finishUnlock = () => resolve({ success: true });
      }));
      vi.spyOn(signalingService, 'lockSession').mockResolvedValue({ success: true });
      const setLock = vi.spyOn(multiPeerWebRTCService, 'setHostLock').mockImplementation(() => {});
      const unlocking = room.toggleLock();
      useAppStore.getState().setConnection({ isLocked: false });
      await room.toggleLock();
      finishUnlock();
      await unlocking;
      expect(setLock.mock.calls).toEqual([[true]]);
    } finally { room.dispose(); }
  });

  it.each(['interrupt', 'leave'] as const)('discards late file selections and unlock replies on %s', async transition => {
    const handlers = vi.spyOn(signalingService, 'on');
    const room = enterRoom('test-room', { admission: 'a', bearer: 'b', hostPin: 'c' },
      { setInvite: vi.fn(), onKicked: vi.fn(), setRotationNotice: vi.fn() });
    try {
      await vi.waitFor(() => expect(useAppStore.getState().connection.status).toBe('waiting-for-peer'));
      useAppStore.getState().setBroadcastMode(true);
      vi.spyOn(multiPeerWebRTCService, 'hasOpenDataChannels', 'get').mockReturnValue(true);
      let finishFile = () => {};
      const broadcast = vi.spyOn(multiPeerFileTransferService, 'broadcastFile')
        .mockImplementation(() => new Promise<void>(resolve => { finishFile = resolve; }));
      let finishUnlock = () => {};
      vi.spyOn(signalingService, 'unlockSession').mockImplementation(() => new Promise(resolve => {
        finishUnlock = () => resolve({ success: true });
      }));
      const setHostLock = vi.spyOn(multiPeerWebRTCService, 'setHostLock');
      const actions = [room.offerFiles([new File(['a'], 'first'), new File(['b'], 'second')]), room.toggleLock()];
      expect(broadcast).toHaveBeenCalledOnce();
      if (transition === 'leave') room.leave();
      else {
        const onInterrupt = handlers.mock.calls.find(([event]) => event === 'onReconnecting')![1] as SignalingEvents['onReconnecting'];
        onInterrupt(null);
      }
      finishFile();
      finishUnlock();
      await Promise.all(actions);
      expect(broadcast).toHaveBeenCalledOnce();
      expect(useAppStore.getState().queuedFiles.some(q => q.file.name === 'second')).toBe(false);
      expect(setHostLock).not.toHaveBeenCalled();
    } finally { room.dispose(); }
  });
});
