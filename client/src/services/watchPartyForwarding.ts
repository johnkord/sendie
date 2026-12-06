import type { DataChannelMessage } from '../types';
import { WATCH_PARTY_FORWARD_CHUNK_SIZE } from './watchPartyTransferPolicy';

interface ForwardRecipient {
  active(): boolean;
  bufferedAmount(): number;
  acknowledged(): number;
  send(message: DataChannelMessage): boolean;
  progress(chunkIndex: number): void;
}

/** Send only after the recipient accepts. A delivered end record still needs a player-ready reply. */
export async function sendForwardedMovie(file: File, sessionId: string, peer: ForwardRecipient) {
  const chunks = Math.ceil(file.size / WATCH_PARTY_FORWARD_CHUNK_SIZE);
  for (let index = 0; index < chunks; index++) {
    while (peer.active() && (peer.bufferedAmount() > 128 * 1024 || peer.acknowledged() + 256 < index))
      await new Promise(resolve => setTimeout(resolve, 50));
    if (!peer.active()) return 'cancelled';
    const offset = index * WATCH_PARTY_FORWARD_CHUNK_SIZE;
    const bytes = await file.slice(offset, offset + WATCH_PARTY_FORWARD_CHUNK_SIZE).arrayBuffer();
    if (!peer.active()) return 'cancelled';
    if (!peer.send({ type: 'wp-file-chunk-meta', sessionId, chunkIndex: index, data: bytesToBase64(new Uint8Array(bytes)) }))
      return 'closed';
    peer.progress(index);
  }
  if (!peer.active()) return 'cancelled';
  return peer.send({ type: 'wp-file-end', sessionId }) ? 'sent' : 'closed';
}

function bytesToBase64(bytes: Uint8Array): string {
  // arrays (String.fromCharCode.apply has an arg-count cap).
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
