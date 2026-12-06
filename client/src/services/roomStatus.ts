import type { ConnectionState, FileTransferState, PeerConnectionState } from '../types';

export const roomStages = {
  signaling: ['Contacting the room', 'Keep this tab open while signaling connects.'],
  host: ['Waiting for the original host', 'Ask the creator to reconnect their original tab or create a new room if it closed.'],
  guest: ['Waiting for a guest', 'Share the private invite with your guest.'],
  path: ['Establishing a network path', 'Keep both tabs open while the browsers connect.'],
  authentication: ['Authenticating a peer', 'Wait for the encrypted peer indicator before sharing.'],
  consent: ['Waiting for file consent', 'Ask the recipient to review the file offer.'],
  receiving: ['Connected for chat and receiving files', 'Send a chat message or wait for a file offer from the host.'],
  ready: ['Ready to share', 'Choose a file to offer to a connected peer.'],
  interrupted: ['Peer connection interrupted', 'Rejoin using the current private invite.'],
  closed: ['Room disconnected', 'Open the current invite to enter the room.'],
  error: ['Room connection failed', 'Read the connection error below for the next step.'],
} as const;

type Stage = keyof typeof roomStages;

export function observedRoomStage(connection: ConnectionState, peers: Iterable<PeerConnectionState>,
  transfers: readonly FileTransferState[]): Stage {
  if (connection.status === 'error') return 'error';
  if (connection.status === 'disconnected') return 'closed';
  if (connection.status === 'connecting') return 'signaling';
  if (!connection.isHost && !connection.hostConnectionId) return 'host';
  if (transfers.some(t => t.direction === 'send' && t.status !== 'cancelled' && t.status !== 'failed' &&
    Object.values(t.recipients ?? {}).includes('offered'))) return 'consent';
  const roster = Array.from(peers);
  if (roster.some(p => p.status === 'connected' && p.verification === 'pending')) return 'authentication';
  if (roster.some(p => p.status === 'connecting')) return 'path';
  if (roster.some(p => p.dataChannelOpen && p.verification === 'verified'))
    return connection.isHostOnlySending && !connection.isHost ? 'receiving' : 'ready';
  if (roster.some(p => p.status === 'failed' || p.status === 'disconnected')) return 'interrupted';
  return connection.isHost ? 'guest' : 'path';
}

// Only the protocol constant and an enumerated stage may cross the clipboard boundary.
export function roomDiagnostic(stage: unknown) {
  return JSON.stringify({ protocol: 3, stage: typeof stage === 'string' && Object.prototype.hasOwnProperty.call(roomStages, stage) ? stage : 'unknown' });
}
