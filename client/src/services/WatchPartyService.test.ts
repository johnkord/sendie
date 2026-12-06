import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataChannelMessage } from '../types';
import { useAppStore } from '../stores/appStore';

const harness = vi.hoisted(() => ({
  dataHandler: null as ((peerId: string, data: ArrayBuffer | string) => void) | null,
  opened: null as ((peerId: string) => void) | null,
  openPeers: [] as string[],
  verified: true,
  sendTo: vi.fn((_peerId: string, _data: ArrayBuffer | string) => true),
  broadcast: vi.fn(() => ({ success: [], failed: [] })),
}));

vi.mock('./MultiPeerWebRTCService', () => ({
  multiPeerWebRTCService: {
    on: vi.fn((event: string, handler: (peerId: string, data: ArrayBuffer | string) => void) => {
      if (event === 'onDataChannelMessage') harness.dataHandler = handler;
      if (event === 'onDataChannelOpen') harness.opened = id => handler(id, '');
      return () => {};
    }),
    sendTo: harness.sendTo,
    broadcast: harness.broadcast,
    getOpenChannels: vi.fn(() => harness.openPeers),
    isDataChannelOpen: vi.fn(() => harness.verified),
    getBufferedAmount: vi.fn(() => 0),
    getCurrentRoundTripTime: vi.fn(async () => 0.01),
  },
}));

vi.mock('./SignalingService', () => ({
  signalingService: {
    getLocalConnectionId: vi.fn(() => 'local-peer'),
  },
}));

vi.mock('./CryptoService', () => ({
  cryptoService: {
    generateFileId: vi.fn(() => 'watch-session'),
  },
}));

import { watchPartyService } from './WatchPartyService';

const peerId = 'remote-host';

function emit(message: DataChannelMessage): void {
  if (!harness.dataHandler) throw new Error('Watch-party data handler was not registered.');
  harness.dataHandler(peerId, JSON.stringify(message));
}

function startMessage(mediaSize = 4): Extract<DataChannelMessage, { type: 'wp-file-start' }> {
  return {
    type: 'wp-file-start',
    sessionId: 'watch-session',
    hostPeerId: peerId,
    mediaName: 'clip.mp4',
    mediaSize,
    mediaType: 'video/mp4',
    totalChunks: 1,
  };
}

function sentMessages(): DataChannelMessage[] {
  return harness.sendTo.mock.calls.map((call) => JSON.parse(String(call[1])) as DataChannelMessage);
}

describe('WatchPartyService forward receive protocol', () => {
  beforeEach(() => {
    watchPartyService.leave();
    watchPartyService.resetAcceptIncomingMedia();
    harness.verified = true;
    harness.openPeers = [];
    harness.sendTo.mockClear();
    harness.broadcast.mockClear();
    useAppStore.setState((state) => ({
      connection: {
        ...state.connection,
        isHostOnlySending: false,
        hostConnectionId: null,
      },
    }));
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {},
    });
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:watch-party-test'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
  });

  it('declines unverified media before asking the user', () => {
    harness.verified = false;
    const accept = vi.fn(async () => true);
    watchPartyService.setAcceptIncomingMedia(accept);

    emit(startMessage());

    expect(accept).not.toHaveBeenCalled();
    expect(sentMessages()).toContainEqual({
      type: 'wp-file-decline',
      sessionId: 'watch-session',
    });
    expect(watchPartyService.getState().role).toBe('idle');
  });

  it('stops a guest-hosted party when the room restricts sending, including for later listeners', async () => {
    harness.openPeers = [peerId];
    await watchPartyService.startAsHost(new File(['sample movie'], 'movie.webm'), 'forward');
    expect(sentMessages().some(m => m.type === 'wp-file-start')).toBe(true);
    useAppStore.getState().setConnection({ isHostOnlySending: true, hostConnectionId: peerId });
    watchPartyService.enforceSendingPolicy();
    expect(watchPartyService.getState().role).toBe('idle');
    harness.sendTo.mockClear();
    emit({ type: 'wp-file-accept', sessionId: 'watch-session' });
    harness.opened!('late-viewer');
    await Promise.resolve();
    expect(sentMessages()).toEqual([]);
  });

  it.each(['pause', 'leave'])('does not restart playback after %s during the play lookahead', async action => {
    vi.useFakeTimers();
    const video = document.createElement('video');
    const play = vi.spyOn(video, 'play').mockResolvedValue();
    vi.spyOn(video, 'pause').mockImplementation(() => {});
    const next = document.createElement('video');
    const playNext = vi.spyOn(next, 'play').mockResolvedValue();
    const file = new File(['test movie'], 'movie.webm');
    harness.openPeers = [peerId];
    try {
      await watchPartyService.startAsHost(file);
      const detach = watchPartyService.attachVideoElement(video);
      watchPartyService.hostPlay();
      if (action === 'pause') watchPartyService.hostPause();
      else {
        detach();
        watchPartyService.leave();
        await watchPartyService.startAsHost(file);
        watchPartyService.attachVideoElement(next);
      }
      await vi.advanceTimersByTimeAsync(1000);
      expect(play).not.toHaveBeenCalled();
      expect(playNext).not.toHaveBeenCalled();
    } finally { watchPartyService.leave(); vi.useRealTimers(); }
  });

  async function receiveMovie() {
    watchPartyService.setAcceptIncomingMedia(async () => true);
    emit(startMessage());

    await vi.waitFor(() => {
      expect(sentMessages()).toContainEqual({
        type: 'wp-file-accept',
        sessionId: 'watch-session',
      });
    });

    emit({
      type: 'wp-file-chunk-meta',
      sessionId: 'watch-session',
      chunkIndex: 0,
      data: btoa(String.fromCharCode(1, 2, 3, 4)),
    });
    emit({ type: 'wp-file-end', sessionId: 'watch-session' });

    await vi.waitFor(() => expect(watchPartyService.getState().playbackUrl).toBe('blob:watch-party-test'));
  }

  it.each(['error', 'leave'] as const)('declines the completed movie once on %s before playback', async outcome => {
    await receiveMovie();
    const player = document.createElement('video');
    Object.defineProperties(player, {
      currentSrc: { configurable: true, value: 'blob:earlier-movie' }, readyState: { configurable: true, value: 0 },
      error: { configurable: true, value: { code: 4 } },
    });
    const detach = watchPartyService.attachVideoElement(player);
    try {
      player.dispatchEvent(new Event('error'));
      expect(sentMessages().some(m => m.type === 'wp-file-decline')).toBe(false);
      Object.defineProperty(player, 'currentSrc', { value: 'blob:watch-party-test' });
      if (outcome === 'error') {
        player.dispatchEvent(new Event('error'));
        emit({ type: 'wp-timeline', seq: 1, sessionId: 'watch-session', hostPeerId: peerId,
          playing: false, anchorMono: 1, anchorTime: 0, playbackRate: 1, hostMono: 1,
          mediaName: 'clip.mp4', mediaDuration: 24 });
        expect(watchPartyService.getState().error).toBe('This browser could not play the forwarded movie.');
      } else watchPartyService.leave();
      expect(sentMessages().filter(m => m.type === 'wp-file-decline')).toEqual([
        { type: 'wp-file-decline', sessionId: 'watch-session' },
      ]);
      expect(harness.sendTo).toHaveBeenCalledWith(peerId, JSON.stringify({ type: 'wp-file-decline', sessionId: 'watch-session' }));
      Object.defineProperties(player, { readyState: { value: 2 }, error: { value: null } });
      player.dispatchEvent(new Event('loadeddata'));
      watchPartyService.leave();
      expect(sentMessages().filter(m => m.type === 'wp-file-ready')).toHaveLength(0);
      expect(sentMessages().filter(m => m.type === 'wp-file-decline')).toHaveLength(1);
    } finally { detach(); }
  });

  it('accepts, commits, and acknowledges exact media bytes', async () => {
    await receiveMovie();
    expect(sentMessages().some(message => message.type === 'wp-file-ready')).toBe(false);
    const player = document.createElement('video');
    Object.defineProperties(player, {
      currentSrc: { value: 'blob:watch-party-test' }, readyState: { value: 2 },
    });
    const detach = watchPartyService.attachVideoElement(player);
    player.dispatchEvent(new Event('canplay'));
    expect(sentMessages().filter(message => message.type === 'wp-file-ready'))
      .toEqual([{ type: 'wp-file-ready', sessionId: 'watch-session' }]);
    detach();
    const state = watchPartyService.getState();
    expect(state.mode).toBe('local');
    expect(state.localFile?.name).toBe('clip.mp4');
    expect(state.localFile?.size).toBe(4);
    expect(state.playbackUrl).toBe('blob:watch-party-test');
  });

  it('declines a transfer whose decoded chunk length does not match metadata', async () => {
    watchPartyService.setAcceptIncomingMedia(async () => true);
    emit(startMessage());
    await vi.waitFor(() => expect(watchPartyService.getState().mode).toBe('forward'));

    emit({
      type: 'wp-file-chunk-meta',
      sessionId: 'watch-session',
      chunkIndex: 0,
      data: btoa(String.fromCharCode(1, 2, 3)),
    });

    expect(sentMessages()).toContainEqual({
      type: 'wp-file-decline',
      sessionId: 'watch-session',
    });
    expect(watchPartyService.getState().error).toMatch(/expected 4/i);
    expect(watchPartyService.getState().localFile).toBeNull();
  });

  it('notifies the sender when the viewer leaves during receipt', async () => {
    watchPartyService.setAcceptIncomingMedia(async () => true);
    emit(startMessage());
    await vi.waitFor(() => expect(watchPartyService.getState().mode).toBe('forward'));
    harness.sendTo.mockClear();

    watchPartyService.leave();

    expect(sentMessages()).toContainEqual({
      type: 'wp-file-decline',
      sessionId: 'watch-session',
    });
    expect(watchPartyService.getState().role).toBe('idle');
  });

  it('does not reuse consent from a previous room when the same peer has another offer pending', async () => {
    let first!: (answer: boolean) => void, second!: (answer: boolean) => void;
    watchPartyService.setAcceptIncomingMedia(() => new Promise(resolve => { first = resolve; }));
    emit(startMessage());
    watchPartyService.leave();
    harness.sendTo.mockClear();
    watchPartyService.setAcceptIncomingMedia(() => new Promise(resolve => { second = resolve; }));
    emit({ ...startMessage(), sessionId: 'next-party' });
    first(true);
    await Promise.resolve();
    expect(sentMessages()).toHaveLength(0);
    second(false);
    await vi.waitFor(() => expect(sentMessages()).toEqual([{ type: 'wp-file-decline', sessionId: 'next-party' }]));
    expect(watchPartyService.getState().role).toBe('idle');
  });

  it('opens the actual sink without waiting for an optional persistence permission decision', async () => {
    const getDirectory = vi.fn(async () => ({
      getFileHandle: async () => ({ createWritable: async () => ({ abort: async () => {} }) }),
      removeEntry: async () => {},
    }));
    Object.defineProperty(navigator, 'storage', { configurable: true, value: {
      estimate: async () => ({ quota: 1024, usage: 0 }),
      persist: () => new Promise<boolean>(() => {}), getDirectory,
    } });
    watchPartyService.setAcceptIncomingMedia(async () => true);
    emit(startMessage());
    await vi.waitFor(() => expect(sentMessages()).toContainEqual({ type: 'wp-file-accept', sessionId: 'watch-session' }));
    expect(getDirectory).toHaveBeenCalledOnce();
  });
});
