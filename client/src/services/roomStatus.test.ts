import { expect, it } from 'vitest';
import { observedRoomStage, roomDiagnostic, roomStages } from './roomStatus';
import { useAppStore } from '../stores/appStore';
import type { FileTransferState, PeerConnectionState } from '../types';

it('uses observed room, peer and recipient states for the next action', () => {
  const room = { ...useAppStore.getState().connection, status: 'waiting-for-peer' as const, hostConnectionId: 'host' };
  const peer = { status: 'connecting', verification: 'pending' } as PeerConnectionState;
  expect(observedRoomStage({ ...room, hostConnectionId: null }, [], [])).toBe('host');
  expect(observedRoomStage({ ...room, isHost: true }, [], [])).toBe('guest');
  expect(observedRoomStage(room, [peer], [])).toBe('path');
  expect(observedRoomStage(room, [{ ...peer, status: 'connected' }], [])).toBe('authentication');
  const offer = { direction: 'send', recipients: { 'private-peer': 'offered' }, fileName: 'private-name' } as unknown as FileTransferState;
  expect(roomDiagnostic(observedRoomStage(room, [peer], [offer]))).toBe('{"protocol":3,"stage":"consent"}');
});

it('uses the sending policy and reported host presence for an admitted guest', () => {
  const store = useAppStore.getState();
  try {
    store.addPeer('host', { status: 'connected', dataChannelOpen: true, verification: 'verified' });
    store.addPeer('other-guest', { status: 'connected', dataChannelOpen: true, verification: 'verified' });
    const room = { ...store.connection, status: 'connected' as const, hostConnectionId: 'host', isHostOnlySending: true };
    expect(observedRoomStage(room, useAppStore.getState().peers.values(), [])).toBe('receiving');
    store.removePeer('host');
    store.updatePeer('other-guest', { status: 'disconnected', dataChannelOpen: false, verification: 'pending' });
    // Signaling can report host departure while the remaining guest is still in the roster.
    expect(observedRoomStage({ ...room, hostConnectionId: null }, useAppStore.getState().peers.values(), [])).toBe('host');
  } finally { store.clearPeers(); }
});

it('serializes only fixed labels even for an unknown or inherited property', () => {
  for (const raw of [location.href, 'constructor', '__proto__', 'cookie=private', '192.0.2.1', 'a=fingerprint:secret',
    '#k=secret', { stage: 'ready', pin: 'secret', safetyCode: 'private', filename: 'private', connectionId: 'private' }])
    expect(roomDiagnostic(raw)).toBe('{"protocol":3,"stage":"unknown"}');
  for (const stage of Object.keys(roomStages))
    expect(JSON.parse(roomDiagnostic(stage))).toEqual({ protocol: 3, stage });
});
