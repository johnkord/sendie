import { describe, expect, it } from 'vitest';
import { signalingSdp } from './rtcSdp';

describe('signaled RTP feedback', () => {
  it('removes only references to formats absent in the same RTP media section', () => {
    const lines = [
      'v=0', 'a=group:BUNDLE 0 1 2', 'a=fingerprint:sha-256 aa:bb',
      'm=audio 9 UDP/TLS/RTP/SAVPF 121', 'a=mid:0', 'a=rtcp-fb:121 nack',
      'm=video 9 UDP/TLS/RTP/SAVPF 120', 'a=mid:1', 'a=rtpmap:120 VP8/90000', 'a=fmtp:120 max-fr=60',
      'a=rtcp-fb:120 nack pli', 'a=rtcp-fb:* transport-cc', 'a=ice-ufrag:test',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'a=mid:2', 'a=sctp-port:5000', '',
    ];
    const good = lines.join('\r\n');
    const firefox = good.replace('a=rtcp-fb:120 nack pli', 'a=rtcp-fb:121 nack\r\na=rtcp-fb:126 ccm fir\r\na=rtcp-fb:120 nack pli');
    expect(signalingSdp(firefox)).toBe(good);
    expect(signalingSdp(good)).toBe(good);
  });
});
