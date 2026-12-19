import { DisconnectReason } from 'livekit-client';

/**
 * What a LiveKit room ending means for putting the call back:
 * - 'rejoin': the connection was lost (network, LiveKit restarting). LiveKit
 *   gives no reason when it gives up reconnecting;
 * - 'leave': someone ended this call on purpose (another device or window
 *   took over, the user was removed, the room was deleted), so forget it;
 * - 'none': this client hung up itself, by hand or because the page is
 *   going away, and whatever did that decides.
 */
export function afterRoomDisconnect(
  reason: DisconnectReason | undefined,
): 'rejoin' | 'leave' | 'none' {
  switch (reason) {
    case DisconnectReason.CLIENT_INITIATED:
      return 'none';
    case DisconnectReason.DUPLICATE_IDENTITY:
    case DisconnectReason.PARTICIPANT_REMOVED:
    case DisconnectReason.ROOM_DELETED:
    case DisconnectReason.USER_REJECTED:
      return 'leave';
    default:
      return 'rejoin';
  }
}
