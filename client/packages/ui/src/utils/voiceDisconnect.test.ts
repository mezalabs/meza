import { DisconnectReason } from 'livekit-client';
import { expect, it } from 'vitest';
import { afterRoomDisconnect } from './voiceDisconnect.ts';

it('leaves it to this client when it hung up itself', () => {
  expect(afterRoomDisconnect(DisconnectReason.CLIENT_INITIATED)).toBe('none');
});

it.each([
  DisconnectReason.DUPLICATE_IDENTITY,
  DisconnectReason.PARTICIPANT_REMOVED,
  DisconnectReason.ROOM_DELETED,
  DisconnectReason.USER_REJECTED,
])('forgets a call ended on purpose (%s)', (reason) => {
  expect(afterRoomDisconnect(reason)).toBe('leave');
});

it.each([
  undefined, // LiveKit gave up reconnecting
  DisconnectReason.UNKNOWN_REASON,
  DisconnectReason.SIGNAL_CLOSE,
  DisconnectReason.SERVER_SHUTDOWN,
  DisconnectReason.JOIN_FAILURE,
  DisconnectReason.CONNECTION_TIMEOUT,
  DisconnectReason.MEDIA_FAILURE,
  DisconnectReason.STATE_MISMATCH,
])('rejoins a lost connection (%s)', (reason) => {
  expect(afterRoomDisconnect(reason)).toBe('rejoin');
});
