// search/index-config.ts — the FlexSearch document every channel index uses.
// Shared by the worker and the tests, so what the tests tokenise is what the
// app stores.
import { Document } from 'flexsearch';

/**
 * Fields kept per message. `content` is the decrypted text, kept so results
 * show the message without asking the server for it (a request would tell
 * the server which messages matched). See docs/ENCRYPTION.md, Local search
 * index.
 */
export const STORED_FIELDS = [
  'id',
  'channelId',
  'authorId',
  'content',
  'createdAt',
  'hasAttachment',
  'hasMention',
] as const;

/**
 * One channel's index. `forward` indexes every prefix of every word, so
 * typing part of a word finds it; the default encoder lowercases, strips
 * punctuation and folds repeated letters.
 */
export function createIndexDocument(): Document {
  return new Document({
    document: {
      id: 'id',
      index: [{ field: 'content', tokenize: 'forward' }],
      store: [...STORED_FIELDS],
      tag: [{ field: 'channelId' }, { field: 'authorId' }],
    },
    resolution: 5,
    commit: false,
  });
}
