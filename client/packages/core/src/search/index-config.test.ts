// The index the app persists, exercised in memory: what a query finds is
// what the tokeniser put in the index.
import type { DocumentData } from 'flexsearch';
import { describe, expect, it } from 'vitest';
import { createIndexDocument } from './index-config.ts';
import type { IndexableMessage } from './types.ts';

function message(id: string, content: string, authorId = 'alice') {
  return {
    id,
    channelId: 'CH',
    authorId,
    content,
    createdAt: 1_700_000_000_000,
    hasAttachment: false,
    hasMention: false,
  } satisfies IndexableMessage;
}

function build(...msgs: IndexableMessage[]) {
  const doc = createIndexDocument();
  for (const m of msgs) doc.add(m as unknown as DocumentData);
  return doc;
}

async function ids(
  doc: ReturnType<typeof build>,
  query: string,
  authorId?: string,
) {
  const res = await doc.search({
    query,
    tag: authorId ? { authorId } : undefined,
    enrich: true,
  });
  return res.flatMap((field) => field.result.map((hit) => hit.id)).sort();
}

describe('search tokenising', () => {
  const doc = build(
    message('m1', 'All messages are encrypted with per-channel keys.'),
    message('m2', 'I pushed a fix for the voice chat issue earlier today.'),
    message('m3', 'Nice work!', 'bob'),
  );

  it('finds whole words, case-insensitively', async () => {
    expect(await ids(doc, 'encrypted')).toEqual(['m1']);
    expect(await ids(doc, 'VOICE')).toEqual(['m2']);
  });

  it('finds a word from its beginning (forward tokenising)', async () => {
    expect(await ids(doc, 'encr')).toEqual(['m1']);
    expect(await ids(doc, 'pus')).toEqual(['m2']);
  });

  it('ignores punctuation', async () => {
    expect(await ids(doc, 'work')).toEqual(['m3']);
    expect(await ids(doc, 'per channel')).toEqual(['m1']);
  });

  it('does not match the middle of a word', async () => {
    expect(await ids(doc, 'crypted')).toEqual([]);
  });

  it('needs every word of a query', async () => {
    expect(await ids(doc, 'voice issue')).toEqual(['m2']);
    expect(await ids(doc, 'voice keys')).toEqual([]);
  });

  it('filters by author tag', async () => {
    expect(await ids(doc, 'work', 'bob')).toEqual(['m3']);
    expect(await ids(doc, 'work', 'alice')).toEqual([]);
  });

  it('stores the text, so a hit can be shown without the server', async () => {
    const [field] = await doc.search({ query: 'nice', enrich: true });
    expect(field.result[0].doc).toMatchObject({
      id: 'm3',
      authorId: 'bob',
      content: 'Nice work!',
    });
  });
});

describe('index updates', () => {
  it('adding an indexed ID replaces it (an edit)', async () => {
    const doc = build(message('m1', 'original wording'));
    doc.add(message('m1', 'edited wording') as unknown as DocumentData);
    expect(await ids(doc, 'original')).toEqual([]);
    expect(await ids(doc, 'edited')).toEqual(['m1']);
  });

  it('removing an ID drops it (a delete)', async () => {
    const doc = build(message('m1', 'secret plan'), message('m2', 'plan b'));
    doc.remove('m1');
    expect(await ids(doc, 'plan')).toEqual(['m2']);
    expect(await ids(doc, 'secret')).toEqual([]);
  });
});
