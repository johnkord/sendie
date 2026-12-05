import { createRoomCredential, type RoomCredential } from './roomCredential';

export type RoomInvite = Readonly<{ admission: string; bearer: string; hostPin: string }>;
export const validPin = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export const validBearer = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(v);
export function matchesBearer(expected: string, presented: string): boolean {
  if (!validBearer(expected) || !validBearer(presented)) return false;
  let different = 0;
  for (let i = 0; i < expected.length; i++) different |= expected.charCodeAt(i) ^ presented.charCodeAt(i);
  return different === 0;
}
export function freshBearer(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function readInvite(hash: string): RoomInvite | null {
  const m = /^#k=([A-Za-z0-9_-]{22})&a=([A-Za-z0-9_-]{43})&h=([0-9a-f]{64})$/.exec(hash);
  return m && validBearer(m[2]) ? { admission: m[1], bearer: m[2], hostPin: m[3] } : null;
}
export function invitePath(room: string, invite: RoomInvite): string {
  return `/v3/s/${room}#k=${invite.admission}&a=${invite.bearer}&h=${invite.hostPin}`;
}

// Only the creator tab owns this authority. A URL, cookie or server host flag cannot reconstruct it.
let hosted: { room: string; identity: RoomCredential } | null = null;
export async function createHostInvite(room: string, admission: string): Promise<RoomInvite> {
  const identity = await createRoomCredential();
  hosted?.identity.privateKey.fill(0);
  hosted = { room, identity };
  return { admission, bearer: freshBearer(), hostPin: identity.pin };
}
export function hostIdentity(room: string, invite: RoomInvite): RoomCredential | null {
  return hosted?.room === room && hosted.identity.pin === invite.hostPin ? hosted.identity : null;
}
export function forgetHost(room: string) {
  if (hosted?.room === room) { hosted.identity.privateKey.fill(0); hosted = null; }
}
