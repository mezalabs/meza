import { beforeEach, describe, expect, it } from 'vitest';
import type { VoiceChannelParticipant } from './voiceParticipants.ts';
import {
  mergeSnapshot,
  useVoiceParticipantsStore,
} from './voiceParticipants.ts';

const participant = (
  userId: string,
  overrides?: Partial<VoiceChannelParticipant>,
): VoiceChannelParticipant => ({
  userId,
  isMuted: false,
  isDeafened: false,
  isStreamingVideo: false,
  ...overrides,
});

beforeEach(() => {
  useVoiceParticipantsStore.setState({
    byChannel: {},
    clock: 0,
    liveAt: {},
    snapshotAt: {},
  });
});

describe('voiceParticipants store', () => {
  describe('applySnapshot', () => {
    const store = () => useVoiceParticipantsStore.getState();
    const ids = (channelId: string) =>
      store().byChannel[channelId]?.map((p) => p.userId);

    it('fills a channel from a snapshot', () => {
      const t = store().beginSnapshot();
      store().applySnapshot('ch1', [participant('u1'), participant('u2')], t);

      expect(ids('ch1')).toEqual(['u1', 'u2']);
    });

    it('drops participants the snapshot no longer lists', () => {
      store().applySnapshot(
        'ch1',
        [participant('u1'), participant('u2')],
        store().beginSnapshot(),
      );
      store().applySnapshot(
        'ch1',
        [participant('u2')],
        store().beginSnapshot(),
      );

      expect(ids('ch1')).toEqual(['u2']);
    });

    it('takes mute and screen share from the server but keeps deafen', () => {
      store().upsertParticipant('ch1', participant('u1', { isDeafened: true }));
      store().applySnapshot(
        'ch1',
        [{ userId: 'u1', isMuted: true, isStreamingVideo: true }],
        store().beginSnapshot(),
      );

      expect(store().byChannel.ch1).toEqual([
        participant('u1', {
          isMuted: true,
          isStreamingVideo: true,
          isDeafened: true,
        }),
      ]);
    });

    // The reported bug: two users join at once, and a poll sent before the
    // second join is answered after the room announced it.
    it('keeps a participant who joined live after the snapshot was requested', () => {
      const t = store().beginSnapshot();
      store().upsertParticipant('ch1', participant('alice'));
      store().upsertParticipant('ch1', participant('bob'));
      store().applySnapshot('ch1', [participant('alice')], t);

      expect(ids('ch1')).toEqual(['alice', 'bob']);
    });

    it('does not bring back a participant who left live after the request', () => {
      store().upsertParticipant('ch1', participant('alice'));
      store().upsertParticipant('ch1', participant('bob'));
      const t = store().beginSnapshot();
      store().removeParticipant('ch1', 'bob');
      store().applySnapshot(
        'ch1',
        [participant('alice'), participant('bob')],
        t,
      );

      expect(ids('ch1')).toEqual(['alice']);
    });

    it('keeps a live change made after the request', () => {
      store().upsertParticipant('ch1', participant('u1'));
      const t = store().beginSnapshot();
      store().updateParticipant('ch1', 'u1', { isMuted: true });
      store().applySnapshot('ch1', [participant('u1', { isMuted: false })], t);

      expect(store().byChannel.ch1?.[0].isMuted).toBe(true);
    });

    it('overrides live changes made before the request', () => {
      store().upsertParticipant('ch1', participant('alice'));
      store().upsertParticipant('ch1', participant('bob'));
      store().applySnapshot(
        'ch1',
        [participant('alice', { isMuted: true })],
        store().beginSnapshot(),
      );

      expect(store().byChannel.ch1).toEqual([
        participant('alice', { isMuted: true }),
      ]);
    });

    it('ignores a snapshot answered after a newer one', () => {
      const older = store().beginSnapshot();
      const newer = store().beginSnapshot();
      store().applySnapshot(
        'ch1',
        [participant('alice'), participant('bob')],
        newer,
      );
      store().applySnapshot('ch1', [participant('alice')], older);

      expect(ids('ch1')).toEqual(['alice', 'bob']);
    });

    it('orders snapshots per channel', () => {
      const t1 = store().beginSnapshot();
      const t2 = store().beginSnapshot();
      store().applySnapshot('ch2', [participant('u2')], t2);
      store().applySnapshot('ch1', [participant('u1')], t1);

      expect(ids('ch1')).toEqual(['u1']);
      expect(ids('ch2')).toEqual(['u2']);
    });

    it('keeps the pinned local user the server does not list yet', () => {
      store().upsertParticipant('ch1', participant('me'));
      const t = store().beginSnapshot();
      store().applySnapshot('ch1', [participant('other')], t, 'me');

      expect(ids('ch1')).toEqual(['me', 'other']);
    });

    it('drops the local user when not pinned', () => {
      store().upsertParticipant('ch1', participant('me'));
      const t = store().beginSnapshot();
      store().applySnapshot('ch1', [participant('other')], t, null);

      expect(ids('ch1')).toEqual(['other']);
    });

    it('keeps the current order and appends newcomers', () => {
      store().applySnapshot(
        'ch1',
        [participant('b'), participant('a')],
        store().beginSnapshot(),
      );
      store().applySnapshot(
        'ch1',
        [participant('c'), participant('a'), participant('b')],
        store().beginSnapshot(),
      );

      expect(ids('ch1')).toEqual(['b', 'a', 'c']);
    });
  });

  // Both clients of the reported bug, as the store sees them. Each polled
  // just before joining; the LiveKit room then delivers what it knows; the
  // stale poll answers land last.
  describe('two users joining at once', () => {
    const store = () => useVoiceParticipantsStore.getState();
    const ids = () =>
      store()
        .byChannel.voice?.map((p) => p.userId)
        .sort();

    it('the first joiner ends up with both', () => {
      const t = store().beginSnapshot();
      store().upsertParticipant('voice', participant('alice')); // optimistic
      store().upsertParticipant('voice', participant('bob')); // ParticipantConnected
      store().applySnapshot('voice', [], t, 'alice');

      expect(ids()).toEqual(['alice', 'bob']);
    });

    it('the second joiner ends up with both', () => {
      const t = store().beginSnapshot();
      store().upsertParticipant('voice', participant('bob')); // optimistic
      // Alice came in the join response, with no ParticipantConnected.
      store().syncRoom('voice', [{ userId: 'bob' }, { userId: 'alice' }]);
      store().applySnapshot('voice', [participant('alice')], t, 'bob');

      expect(ids()).toEqual(['alice', 'bob']);
    });
  });

  describe('syncRoom', () => {
    const store = () => useVoiceParticipantsStore.getState();

    it("replaces membership with the room's", () => {
      store().upsertParticipant('ch1', participant('gone'));
      store().upsertParticipant('ch1', participant('me'));
      store().syncRoom('ch1', [
        { userId: 'me' },
        { userId: 'peer', isMuted: true },
      ]);

      expect(store().byChannel.ch1).toEqual([
        participant('me'),
        participant('peer', { isMuted: true }),
      ]);
    });

    it('keeps fields the room does not report', () => {
      store().upsertParticipant(
        'ch1',
        participant('me', { isDeafened: true, isMuted: true }),
      );
      store().syncRoom('ch1', [{ userId: 'me', isStreamingVideo: true }]);

      expect(store().byChannel.ch1).toEqual([
        participant('me', {
          isDeafened: true,
          isMuted: true,
          isStreamingVideo: true,
        }),
      ]);
    });

    it('wins over a snapshot requested before it, joins and leaves alike', () => {
      store().upsertParticipant('ch1', participant('left'));
      const t = store().beginSnapshot();
      store().syncRoom('ch1', [{ userId: 'joined' }]);
      store().applySnapshot('ch1', [participant('left')], t);

      expect(store().byChannel.ch1?.map((p) => p.userId)).toEqual(['joined']);
    });

    it('yields to a snapshot requested after it', () => {
      store().syncRoom('ch1', [{ userId: 'u1' }]);
      store().applySnapshot('ch1', [], store().beginSnapshot());

      expect(store().byChannel.ch1).toEqual([]);
    });
  });

  describe('mergeSnapshot', () => {
    it('ignores live changes at or before the request', () => {
      const merged = mergeSnapshot([participant('u1')], [], 5, { u1: 5 });
      expect(merged).toEqual([]);
    });

    it('keeps an entry changed after the request', () => {
      const merged = mergeSnapshot([participant('u1')], [], 5, { u1: 6 });
      expect(merged).toEqual([participant('u1')]);
    });
  });

  describe('upsertParticipant', () => {
    it('adds a participant to an empty channel', () => {
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1'));

      const list = useVoiceParticipantsStore.getState().byChannel.ch1;
      expect(list).toHaveLength(1);
      expect(list?.[0].userId).toBe('u1');
    });

    it('updates an existing participant by userId', () => {
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1'));
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1', { isMuted: true }));

      const list = useVoiceParticipantsStore.getState().byChannel.ch1;
      expect(list).toHaveLength(1);
      expect(list?.[0].isMuted).toBe(true);
    });

    it('appends a new participant to an existing channel', () => {
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1'));
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u2'));

      expect(useVoiceParticipantsStore.getState().byChannel.ch1).toHaveLength(
        2,
      );
    });
  });

  describe('updateParticipant', () => {
    it('patches an existing participant', () => {
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1'));
      useVoiceParticipantsStore
        .getState()
        .updateParticipant('ch1', 'u1', { isStreamingVideo: true });

      const p = useVoiceParticipantsStore.getState().byChannel.ch1?.[0];
      expect(p.isStreamingVideo).toBe(true);
      // Other fields unchanged
      expect(p.isMuted).toBe(false);
    });

    it('is a no-op when participant does not exist', () => {
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1'));
      useVoiceParticipantsStore
        .getState()
        .updateParticipant('ch1', 'unknown', { isStreamingVideo: true });

      const p = useVoiceParticipantsStore.getState().byChannel.ch1?.[0];
      expect(p.isStreamingVideo).toBe(false);
    });

    it('is a no-op when channel does not exist', () => {
      useVoiceParticipantsStore
        .getState()
        .updateParticipant('nonexistent', 'u1', { isStreamingVideo: true });

      expect(
        useVoiceParticipantsStore.getState().byChannel.nonexistent,
      ).toBeUndefined();
    });
  });

  describe('removeParticipant', () => {
    it('removes a participant by userId', () => {
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1'));
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u2'));
      useVoiceParticipantsStore.getState().removeParticipant('ch1', 'u1');

      const list = useVoiceParticipantsStore.getState().byChannel.ch1;
      expect(list).toHaveLength(1);
      expect(list?.[0].userId).toBe('u2');
    });

    it('is a no-op for unknown userId', () => {
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1'));
      useVoiceParticipantsStore.getState().removeParticipant('ch1', 'unknown');

      expect(useVoiceParticipantsStore.getState().byChannel.ch1).toHaveLength(
        1,
      );
    });
  });

  describe('clearChannel / clearAll', () => {
    it('clearChannel removes a single channel', () => {
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1'));
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch2', participant('u2'));
      useVoiceParticipantsStore.getState().clearChannel('ch1');

      expect(
        useVoiceParticipantsStore.getState().byChannel.ch1,
      ).toBeUndefined();
      expect(useVoiceParticipantsStore.getState().byChannel.ch2).toHaveLength(
        1,
      );
    });

    it('clearAll removes all channels', () => {
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch1', participant('u1'));
      useVoiceParticipantsStore
        .getState()
        .upsertParticipant('ch2', participant('u2'));
      useVoiceParticipantsStore.getState().clearAll();

      expect(useVoiceParticipantsStore.getState().byChannel).toEqual({});
    });
  });
});
