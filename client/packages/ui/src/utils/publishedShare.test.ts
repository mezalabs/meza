import { describe, expect, it } from 'vitest';
import { notePublishing, publishedShare } from './publishedShare.ts';

const plain = { preset: 'h1080fps30', simulcast: false } as const;
const multi = { preset: 'h720fps30', simulcast: true } as const;

describe('publishedShare', () => {
  it('keeps what the share started with when settings change later', () => {
    const track = {};
    notePublishing(plain);
    // "Optimize for" changes after the user set up the next share.
    expect(publishedShare(track, plain)).toEqual(plain);
    expect(publishedShare(track, multi)).toEqual(plain);
  });

  it('ignores settings changed while the share was starting', () => {
    notePublishing(plain);
    expect(publishedShare({}, multi)).toEqual(plain);
  });

  it('gives the next share its own', () => {
    const first = {};
    notePublishing(plain);
    publishedShare(first, plain);
    notePublishing(multi);
    expect(publishedShare({}, multi)).toEqual(multi);
    expect(publishedShare(first, multi)).toEqual(plain);
  });

  it('settles on the current settings without a note', () => {
    const track = {};
    expect(publishedShare(track, multi)).toEqual(multi);
    expect(publishedShare(track, plain)).toEqual(multi);
  });
});
