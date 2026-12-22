import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyVoiceRejoinError,
  clearVoiceRejoin,
  isVoiceRejoinFresh,
  loadVoiceRejoin,
  parseVoiceRejoinRecord,
  saveVoiceRejoin,
  VOICE_REJOIN_DEADLINE_MS,
  VOICE_REJOIN_TTL_MS,
  type VoiceRejoinRecord,
  voicePresenceOf,
  voiceRejoinDelay,
  voiceRejoinKey,
} from './rejoin.ts';

const record: VoiceRejoinRecord = {
  channelId: 'ch1',
  channelName: 'General',
  serverId: 'srv1',
  muted: true,
  deafened: false,
  at: 1_000_000,
};

describe('parseVoiceRejoinRecord', () => {
  it('reads back what was written', () => {
    expect(parseVoiceRejoinRecord(JSON.stringify(record))).toEqual(record);
  });

  it('accepts a channel with no known server', () => {
    const r = { ...record, serverId: null };
    expect(parseVoiceRejoinRecord(JSON.stringify(r))).toEqual(r);
  });

  it('keeps the connection id', () => {
    const r = { ...record, participantSid: 'PA_1' };
    expect(parseVoiceRejoinRecord(JSON.stringify(r))).toEqual(r);
  });

  it('rejects a connection id that is not a string', () => {
    const raw = JSON.stringify({ ...record, participantSid: 1 });
    expect(parseVoiceRejoinRecord(raw)).toBeNull();
  });

  it('drops extra fields', () => {
    const raw = JSON.stringify({ ...record, token: 'secret' });
    expect(parseVoiceRejoinRecord(raw)).toEqual(record);
  });

  it.each([
    ['missing', null],
    ['empty', ''],
    ['not JSON', '{'],
    ['not an object', '42'],
    ['null', 'null'],
    ['no channel', JSON.stringify({ ...record, channelId: '' })],
    ['muted not boolean', JSON.stringify({ ...record, muted: 'yes' })],
    ['deafened missing', JSON.stringify({ ...record, deafened: undefined })],
    ['bad time', JSON.stringify({ ...record, at: 'now' })],
    ['bad server', JSON.stringify({ ...record, serverId: 7 })],
  ])('rejects %s', (_, raw) => {
    expect(parseVoiceRejoinRecord(raw)).toBeNull();
  });
});

describe('isVoiceRejoinFresh', () => {
  it('is fresh right after the call was seen', () => {
    expect(isVoiceRejoinFresh(record, record.at + 5_000)).toBe(true);
  });

  it('is fresh up to the TTL and stale after', () => {
    expect(isVoiceRejoinFresh(record, record.at + VOICE_REJOIN_TTL_MS)).toBe(
      true,
    );
    expect(
      isVoiceRejoinFresh(record, record.at + VOICE_REJOIN_TTL_MS + 1),
    ).toBe(false);
  });

  it('tolerates a little clock skew but not a record from the future', () => {
    expect(isVoiceRejoinFresh(record, record.at - 30_000)).toBe(true);
    expect(isVoiceRejoinFresh(record, record.at - 10 * 60_000)).toBe(false);
  });

  it('keeps the TTL between 10 and 15 minutes', () => {
    expect(VOICE_REJOIN_TTL_MS).toBeGreaterThanOrEqual(10 * 60_000);
    expect(VOICE_REJOIN_TTL_MS).toBeLessThanOrEqual(15 * 60_000);
  });
});

describe('voiceRejoinDelay', () => {
  it('backs off, then gives up', () => {
    const delays: number[] = [];
    for (let i = 0; ; i++) {
      const d = voiceRejoinDelay(i);
      if (d === null) break;
      delays.push(d);
    }
    expect(delays.length).toBeGreaterThan(3);
    for (let i = 1; i < delays.length; i++) {
      expect(delays[i]).toBeGreaterThan(delays[i - 1] ?? 0);
    }
    // All of them fit in the time a rejoin is given.
    const total = delays.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(VOICE_REJOIN_DEADLINE_MS);
    expect(total).toBeLessThan(VOICE_REJOIN_TTL_MS);
  });
});

describe('classifyVoiceRejoinError', () => {
  it.each([
    Code.NotFound,
    Code.PermissionDenied,
    Code.InvalidArgument,
    Code.Unauthenticated,
  ])('gives up for code %s', (code) => {
    expect(classifyVoiceRejoinError(new ConnectError('x', code))).toBe('gone');
  });

  it.each([
    Code.Unavailable,
    Code.Internal,
    Code.DeadlineExceeded,
    Code.Unknown,
  ])('retries for code %s', (code) => {
    expect(classifyVoiceRejoinError(new ConnectError('x', code))).toBe('retry');
  });

  it('retries a network or key error', () => {
    expect(classifyVoiceRejoinError(new TypeError('Failed to fetch'))).toBe(
      'retry',
    );
    expect(
      classifyVoiceRejoinError(new Error('Encryption key unavailable')),
    ).toBe('retry');
  });
});

describe('voicePresenceOf', () => {
  it('is null when not in voice anywhere', () => {
    expect(
      voicePresenceOf({ ch1: [{ userId: 'bob' }], ch2: [] }, 'alice', 'ch1'),
    ).toBeNull();
  });

  it('is here when listed in the channel to rejoin', () => {
    expect(
      voicePresenceOf({ ch1: [{ userId: 'alice' }] }, 'alice', 'ch1'),
    ).toBe('here');
  });

  it("is left-behind when listed here as this app's own connection", () => {
    expect(
      voicePresenceOf(
        { ch1: [{ userId: 'alice', participantSid: 'PA_old' }] },
        'alice',
        'ch1',
        'PA_old',
      ),
    ).toBe('left-behind');
  });

  it('is here when listed as another connection, or with no id to match', () => {
    const byChannel = {
      ch1: [{ userId: 'alice', participantSid: 'PA_other' }],
    };
    expect(voicePresenceOf(byChannel, 'alice', 'ch1', 'PA_old')).toBe('here');
    expect(voicePresenceOf(byChannel, 'alice', 'ch1')).toBe('here');
    expect(
      voicePresenceOf({ ch1: [{ userId: 'alice' }] }, 'alice', 'ch1', 'PA_old'),
    ).toBe('here');
  });

  it('is elsewhere when listed in another channel, even if also here', () => {
    expect(
      voicePresenceOf(
        { ch1: [{ userId: 'alice' }], ch2: [{ userId: 'alice' }] },
        'alice',
        'ch1',
      ),
    ).toBe('elsewhere');
    expect(
      voicePresenceOf({ ch2: [{ userId: 'alice' }] }, 'alice', 'ch1'),
    ).toBe('elsewhere');
  });
});

describe('storage', () => {
  let items: Map<string, string>;
  const original = globalThis.localStorage;

  beforeEach(() => {
    items = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => items.get(k) ?? null,
        setItem: (k: string, v: string) => items.set(k, v),
        removeItem: (k: string) => items.delete(k),
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: original,
    });
  });

  it('keeps one record per account', () => {
    saveVoiceRejoin('alice', record);
    saveVoiceRejoin('bob', { ...record, channelId: 'ch2' });
    expect(loadVoiceRejoin('alice')).toEqual(record);
    expect(loadVoiceRejoin('bob')?.channelId).toBe('ch2');
    expect(items.has(voiceRejoinKey('alice'))).toBe(true);
  });

  it('clears only the account asked for', () => {
    saveVoiceRejoin('alice', record);
    saveVoiceRejoin('bob', record);
    clearVoiceRejoin('alice');
    expect(loadVoiceRejoin('alice')).toBeNull();
    expect(loadVoiceRejoin('bob')).toEqual(record);
  });

  it('survives storage that throws', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('full');
        },
        removeItem: () => {
          throw new Error('denied');
        },
      },
    });
    expect(() => saveVoiceRejoin('alice', record)).not.toThrow();
    expect(loadVoiceRejoin('alice')).toBeNull();
    expect(() => clearVoiceRejoin('alice')).not.toThrow();
  });
});
