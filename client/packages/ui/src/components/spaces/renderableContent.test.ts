import { buildMessageContent, buildSpaceShareContent } from '@meza/core';
import { describe, expect, it } from 'vitest';
import { parseRenderableContent } from './renderableContent.ts';

describe('parseRenderableContent', () => {
  it('hides generated fallback text when references render', () => {
    const out = parseRenderableContent(
      buildSpaceShareContent([{ entryId: 'e1', name: 'deck.pdf' }]),
    );
    expect(out.text).toBe('');
    expect(out.spaceRefs).toEqual([{ e: 'e1', n: 'deck.pdf' }]);
  });

  it('keeps a caption the sender typed', () => {
    const out = parseRenderableContent(
      buildSpaceShareContent(
        [{ entryId: 'e1', name: 'deck.pdf' }],
        'final cut',
      ),
    );
    expect(out.text).toBe('final cut');
    expect(out.spaceRefs).toHaveLength(1);
  });

  it('passes ordinary messages through', () => {
    const out = parseRenderableContent(buildMessageContent('hello'));
    expect(out).toEqual({ text: 'hello', spaceRefs: undefined });
  });

  it('treats legacy raw text as text', () => {
    const out = parseRenderableContent(new TextEncoder().encode('plain'));
    expect(out.text).toBe('plain');
  });
});
