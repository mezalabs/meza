import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import {
  ChannelSchema,
  DMChannelSchema,
  MessageSchema,
} from '@meza/gen/meza/v1/models_pb.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { useChannelStore } from '../store/channels.ts';
import { useDMStore } from '../store/dms.ts';
import { pageToIndex, serverIdOf, toIndexable } from './indexer.ts';

const text = (s: string) => new TextEncoder().encode(s);

function msg(fields: MessageInitShape<typeof MessageSchema>) {
  return create(MessageSchema, {
    id: 'M1',
    authorId: 'ALICE',
    createdAt: timestampFromMs(1_700_000_000_000),
    ...fields,
  });
}

describe('toIndexable', () => {
  it('indexes a decrypted message with its metadata', () => {
    expect(
      toIndexable(
        'CH',
        msg({
          encryptedContent: text('hello there'),
          keyVersion: 0,
          mentionEveryone: true,
        }),
      ),
    ).toEqual({
      id: 'M1',
      channelId: 'CH',
      authorId: 'ALICE',
      content: 'hello there',
      createdAt: 1_700_000_000_000,
      hasAttachment: false,
      hasMention: true,
    });
  });

  it('skips a message that is still ciphertext', () => {
    expect(
      toIndexable('CH', msg({ encryptedContent: text('x'), keyVersion: 3 })),
    ).toBeNull();
  });

  it('skips a message without text', () => {
    expect(toIndexable('CH', msg({ keyVersion: 0 }))).toBeNull();
    expect(
      toIndexable('CH', msg({ encryptedContent: text(''), keyVersion: 0 })),
    ).toBeNull();
  });
});

describe('pageToIndex', () => {
  // Pages arrive oldest first; IDs are ULIDs, which sort by time.
  const page = [{ id: '01J3' }, { id: '01J4' }, { id: '01J5' }];

  it('takes the whole page on a first backfill', () => {
    expect(pageToIndex(page, null)).toEqual({
      fresh: page,
      reachedStop: false,
    });
  });

  it('takes only messages newer than the last backfill reached', () => {
    expect(pageToIndex(page, '01J4')).toEqual({
      fresh: [{ id: '01J5' }],
      reachedStop: true,
    });
  });

  it('keeps paging while the page is all newer', () => {
    expect(pageToIndex(page, '01J1')).toEqual({
      fresh: page,
      reachedStop: false,
    });
  });

  it('stops at once when nothing is new', () => {
    expect(pageToIndex(page, '01J5')).toEqual({
      fresh: [],
      reachedStop: true,
    });
  });
});

describe('serverIdOf', () => {
  afterEach(() => {
    useChannelStore.getState().reset();
    useDMStore.getState().reset();
  });

  it("is the server of a channel in the channel store, '' for a DM", () => {
    useChannelStore
      .getState()
      .setChannels('S1', [create(ChannelSchema, { id: 'C1', serverId: 'S1' })]);
    useDMStore.getState().setDMChannels([
      create(DMChannelSchema, {
        channel: create(ChannelSchema, { id: 'D1' }),
      }),
    ]);
    expect(serverIdOf('C1')).toBe('S1');
    expect(serverIdOf('D1')).toBe('');
  });

  it('is null for a channel no store knows', () => {
    expect(serverIdOf('NOWHERE')).toBeNull();
  });
});
