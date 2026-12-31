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
    expect(out).toEqual({
      text: 'hello',
      spaceRefs: undefined,
      attachmentMeta: undefined,
    });
  });

  it('passes on what the sender said of each attachment', () => {
    const out = parseRenderableContent(
      buildMessageContent(
        '',
        new Map([
          [
            'gif',
            {
              microThumb: new Uint8Array([1]),
              filename: 'a.gif',
              contentType: 'image/gif',
              animated: true,
            },
          ],
        ]),
      ),
    );
    expect(out.attachmentMeta?.get('gif')?.animated).toBe(true);
  });

  it('treats legacy raw text as text', () => {
    const out = parseRenderableContent(new TextEncoder().encode('plain'));
    expect(out.text).toBe('plain');
  });
});
