import { multiPeerWebRTCService as rtc } from './MultiPeerWebRTCService';

/** Own a device request until its tracks have been registered and the service takes over. */
export class PendingCapture {
  private current: { stream?: MediaStream } | null = null;

  begin() {
    if (this.current) return null;
    if (!rtc.hasOpenDataChannels) throw new Error('Confirm a peer before starting capture.');
    const generation = rtc.roomGeneration;
    const request: { stream?: MediaStream } = {};
    this.current = request;
    const check = () => {
      if (this.current !== request || generation !== rtc.roomGeneration || !rtc.hasOpenDataChannels)
        throw new Error('Capture was stopped. Start again with a confirmed peer.');
    };
    return {
      take: (stream: MediaStream) => {
        // A permission dialog can resolve long after Stop and even after another Start.
        if (this.current !== request) stream.getTracks().forEach(track => track.stop());
        request.stream = stream;
        check();
      },
      check,
      commit: () => { check(); this.current = null; },
      discard: () => { if (this.current === request) this.cancel(); },
    };
  }

  cancel() {
    const request = this.current;
    this.current = null;
    for (const track of request?.stream?.getTracks() ?? []) rtc.removeLocalTrack(track);
  }
}
