import { beforeEach, describe, expect, it, vi } from 'vitest';

const editMessage = vi.hoisted(() => vi.fn());

vi.mock('@connectrpc/connect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@connectrpc/connect')>()),
  createClient: () => ({ editMessage }),
}));
vi.mock('./federation-transport.ts', () => ({ getSpokeTransport: vi.fn() }));
vi.mock('./federation.ts', () => ({ mapFederationError: String }));
vi.mock('../store/federation.ts', () => ({
  useFederationStore: {
    getState: () => ({ serverIndex: { s1: 'https://spoke.example' } }),
  },
}));

import { spokeEditMessage } from './federation-chat.ts';

describe('spokeEditMessage', () => {
  beforeEach(() => editMessage.mockReset());

  it('sends the mentions of the edited text', async () => {
    editMessage.mockResolvedValue({});
    const params = {
      channelId: 'c1',
      messageId: 'm1',
      encryptedContent: new Uint8Array([1]),
      keyVersion: 2,
      mentionedUserIds: ['u1'],
      mentionedRoleIds: ['r1'],
      mentionEveryone: true,
    };

    await spokeEditMessage('s1', params);

    expect(editMessage).toHaveBeenCalledWith(params);
  });
});
