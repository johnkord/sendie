/**
 * Firefox can retain feedback entries for eliminated codecs after
 * setCodecPreferences. Other browsers reject those references. An rtcp-fb
 * payload number is scoped to its m-line; wildcard feedback remains valid.
 */
export function signalingSdp(sdp: string): string {
  const lines = sdp.split(/(?<=\n)/);
  let formats: Set<string> | null = null;
  return lines.filter(line => {
    if (line.startsWith('m=')) {
      const [media, , protocol, ...payloads] = line.trimEnd().slice(2).split(/[ \t]+/);
      formats = (media === 'video' || media === 'audio') && protocol && /(?:^|\/)RTP\//i.test(protocol)
        ? new Set(payloads) : null;
    }
    const feedback = formats && /^a=rtcp-fb:([0-9]+)(?=[ \t])/.exec(line);
    return !feedback || formats!.has(feedback[1]);
  }).join('');
}
