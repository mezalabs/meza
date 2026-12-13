import { describe, expect, it, vi } from 'vitest';
import { useChannelStore } from './channels.ts';
import { forgetServer, onServerForgotten } from './forget-server.ts';
import { useMemberStore } from './members.ts';

vi.mock('../crypto/channel-keys.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  forgetChannelKeys: vi.fn(),
}));

describe('onServerForgotten', () => {
  it("hears the server and the channels it had, once they're gone", () => {
    useChannelStore.getState().setChannels('s1', [
      { id: 'c1', serverId: 's1' },
      { id: 'c2', serverId: 's1' },
    ] as never);
    useMemberStore.getState().setMembers('s1', [{ userId: 'u1' }] as never);
    const heard: [string, string[], number][] = [];
    const off = onServerForgotten((serverId, channelIds) =>
      heard.push([
        serverId,
        [...channelIds].sort(),
        useChannelStore.getState().byServer[serverId]?.length ?? 0,
      ]),
    );
    forgetServer('s1');
    off();
    forgetServer('s1');
    expect(heard).toEqual([['s1', ['c1', 'c2'], 0]]);
    expect(useMemberStore.getState().byServer).not.toHaveProperty('s1');
  });
});
