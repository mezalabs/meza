import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { VoiceService } from '@meza/gen/meza/v1/voice_pb.ts';
import { transport } from './client.ts';

const voiceClient = createClient(VoiceService, transport);

export function mapVoiceError(err: unknown): string {
  if (err instanceof ConnectError) {
    switch (err.code) {
      case Code.Unauthenticated:
        return 'You must be logged in';
      case Code.PermissionDenied:
        return 'You do not have access to this voice channel';
      case Code.NotFound:
        return 'Voice channel not found';
      case Code.InvalidArgument:
        return 'Invalid voice channel';
      case Code.ResourceExhausted:
        return 'Too many preview requests, please wait';
      case Code.FailedPrecondition:
        return 'No active screen share';
      default:
        return 'Failed to connect to voice';
    }
  }
  return 'An unexpected error occurred';
}

/** Whether the server refused because this account may not use the channel. */
export function isVoiceAccessDenied(err: unknown): boolean {
  return err instanceof ConnectError && err.code === Code.PermissionDenied;
}

export async function joinVoiceChannel(channelId: string) {
  return voiceClient.joinVoiceChannel({ channelId });
}

export async function leaveVoiceChannel(channelId: string) {
  return voiceClient.leaveVoiceChannel({ channelId });
}

export async function getVoiceChannelState(channelId: string) {
  return voiceClient.getVoiceChannelState({ channelId });
}

export async function getStreamPreviewToken(channelId: string) {
  return voiceClient.getStreamPreviewToken({ channelId });
}
