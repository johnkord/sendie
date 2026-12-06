import { expect, it } from 'vitest';
import { observedRoomStage, roomDiagnostic, roomStages } from './roomStatus';
import { useAppStore } from '../stores/appStore';
import type { FileTransferState, PeerConnectionState } from '../types';

it('uses observed room, peer and recipient states for the next action', () => {
  const room = { ...useAppStore.getState().connection, status: 'waiting-for-peer' as const };
  const peer = { status: 'connecting', verification: 'pending' } as PeerConnectionState;
  expect(observedRoomStage(room, [], [])).toBe('host');
  expect(observedRoomStage({ ...room, isHost: true }, [], [])).toBe('guest');
  expect(observedRoomStage(room, [peer], [])).toBe('path');
  expect(observedRoomStage(room, [{ ...peer, status: 'connected' }], [])).toBe('authentication');
  const offer = { direction: 'send', recipients: { 'private-peer': 'offered' }, fileName: 'private-name' } as unknown as FileTransferState;
  expect(roomDiagnostic(observedRoomStage(room, [peer], [offer]))).toBe('{"protocol":3,"stage":"consent"}');
});

it('serializes only fixed labels even for an unknown or inherited property', () => {
  for (const raw of [location.href, 'constructor', '__proto__', 'cookie=private', '192.0.2.1', 'a=fingerprint:secret',
    '#k=secret', { stage: 'ready', pin: 'secret', safetyCode: 'private', filename: 'private', connectionId: 'private' }])
    expect(roomDiagnostic(raw)).toBe('{"protocol":3,"stage":"unknown"}');
  for (const stage of Object.keys(roomStages))
    expect(JSON.parse(roomDiagnostic(stage))).toEqual({ protocol: 3, stage });
});
