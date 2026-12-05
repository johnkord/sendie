import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cameraService } from './CameraService';
import { multiPeerWebRTCService as rtc } from './MultiPeerWebRTCService';
import { screenShareService } from './ScreenShareService';
import { voiceService } from './VoiceService';

class Track extends EventTarget {
  enabled = true;
  readyState = 'live';
  applyConstraints = vi.fn(async () => {});
  constructor(readonly kind: 'video' | 'audio') { super(); }
  stop() { this.readyState = 'ended'; }
}
class Stream {
  constructor(private tracks: Track[]) {}
  getTracks() { return [...this.tracks]; }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  removeTrack(t: Track) { this.tracks = this.tracks.filter(track => t !== track); }
  addTrack(t: Track) { this.tracks.push(t); }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const sources = [
  ['mic', voiceService, 'audio'],
  ['camera', cameraService, 'video'],
  ['screen', screenShareService, 'video'],
] as const;
const requestDevice = vi.fn<() => Promise<Stream>>();
let confirmed: Set<string>;

describe('local capture consent', () => {
  beforeEach(() => {
    requestDevice.mockReset();
    vi.stubGlobal('navigator', { mediaDevices: {
      getUserMedia: requestDevice, getDisplayMedia: requestDevice, getSupportedConstraints: () => ({ systemAudio: true }),
    } });
    vi.stubGlobal('AudioContext', class {
      state = 'running';
      createMediaStreamSource() { return { connect() {} }; }
      createAnalyser() { return {}; }
      async close() {}
    });
    rtc.createPeerConnection('first');
    rtc.createPeerConnection('waiting');
    confirmed = new Set(['first']);
    vi.spyOn(rtc, 'isDataChannelOpen').mockImplementation(id => confirmed.has(id));
  });
  afterEach(() => {
    for (const [, service] of sources) service.reset();
    rtc.resetRoom();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(sources)('coalesces simultaneous %s starts and controls the registered track', async (source, service, kind) => {
    const permission = deferred<Stream>(), track = new Track(kind), stream = new Stream([track]);
    const add = vi.spyOn(rtc, 'addLocalTrack');
    requestDevice.mockReturnValue(permission.promise);
    const first = service.start(), second = service.start();
    expect(requestDevice).toHaveBeenCalledTimes(1);
    permission.resolve(stream);
    await Promise.all([first, second]);
    expect(add).toHaveBeenCalledExactlyOnceWith(track, stream, source);
    if (source === 'mic') {
      voiceService.setMuted(true);
      expect(track.enabled).toBe(false);
    }
    await service.stop();
    expect(track.readyState).toBe('ended');
    expect(service.isActive()).toBe(false);
  });

  it.each(sources)('does not carry a pending %s permission across the last confirmed peer leaving', async (_source, service, kind) => {
    const permission = deferred<Stream>(), stale = new Track(kind);
    const add = vi.spyOn(rtc, 'addLocalTrack');
    requestDevice.mockReturnValue(permission.promise);
    const start = service.start();
    rtc.closePeerConnection('first'); // The unconfirmed peer and its connection still exist.
    confirmed.add('waiting');
    permission.resolve(new Stream([stale]));
    await expect(start).rejects.toThrow('Start again');
    expect(add).not.toHaveBeenCalled();
    expect(stale.readyState).toBe('ended');
    expect(service.isActive()).toBe(false);
  });

  it('stops pending display audio and video during audio setup without disturbing a later explicit share', async () => {
    const constraints = deferred<void>(), audio = new Track('audio'), video = new Track('video'), fresh = new Track('video');
    audio.applyConstraints.mockReturnValue(constraints.promise);
    requestDevice.mockResolvedValueOnce(new Stream([video, audio])).mockResolvedValueOnce(new Stream([fresh]));
    const add = vi.spyOn(rtc, 'addLocalTrack');
    const pending = screenShareService.start({ withAudio: true });
    await vi.waitFor(() => expect(audio.applyConstraints).toHaveBeenCalledOnce());
    expect(add).not.toHaveBeenCalled();
    rtc.closePeerConnection('first');
    screenShareService.reset();
    expect([video.readyState, audio.readyState]).toEqual(['ended', 'ended']);
    confirmed.add('waiting');
    await screenShareService.start();
    constraints.resolve();
    await expect(pending).rejects.toThrow('Start again');
    expect(add.mock.calls.map(([t]) => t)).toEqual([fresh]);
    expect(screenShareService.isActive()).toBe(true);
    await screenShareService.stop();
    expect(fresh.readyState).toBe('ended');
  });

  it('stops a replacement camera even when sender replacement is still settling', async () => {
    const original = new Track('video'), replacement = new Track('video'), fresh = new Track('video');
    requestDevice.mockResolvedValueOnce(new Stream([original])).mockResolvedValueOnce(new Stream([replacement]))
      .mockResolvedValueOnce(new Stream([fresh]));
    await cameraService.start();
    const settle = deferred<void>(), entered = deferred<void>(), replace = rtc.replaceCamera.bind(rtc);
    vi.spyOn(rtc, 'replaceCamera').mockImplementation(async (old, next) => {
      await replace(old, next);
      entered.resolve();
      await settle.promise;
    });
    const switching = cameraService.switchDevice('second-device');
    await entered.promise;
    await cameraService.stop();
    expect([original.readyState, replacement.readyState]).toEqual(['ended', 'ended']);
    await cameraService.start();
    settle.resolve();
    await expect(switching).rejects.toThrow('Start again');
    expect(fresh.readyState).toBe('live');
    expect(cameraService.getLocalStream()?.getVideoTracks()[0]).toBe(fresh);
  });
});
