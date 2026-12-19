import { useTokenText } from '../../hooks/usePlainText.ts';

/**
 * User-written text shown without markdown (a topic, a rule, an embed
 * field), with mentions, channel links and emoji pasted into it as names.
 */
export function TokenText({
  text,
  serverId,
}: {
  text: string;
  serverId?: string;
}) {
  return useTokenText(text, serverId);
}
