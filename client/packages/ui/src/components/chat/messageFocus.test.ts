import { describe, expect, it } from 'vitest';
import { type Focusable, focusFirstConnected } from './messageFocus.ts';

function target(isConnected: boolean) {
  const calls: (FocusOptions | undefined)[] = [];
  const el: Focusable & { calls: typeof calls } = {
    isConnected,
    focus: (options) => calls.push(options),
    calls,
  };
  return el;
}

describe('focusFirstConnected', () => {
  it('focuses the first candidate still in the document', () => {
    const gone = target(false);
    const opener = target(true);
    const row = target(true);
    expect(focusFirstConnected([null, gone, opener, row])).toBe(true);
    expect(gone.calls).toEqual([]);
    expect(opener.calls).toEqual([{ preventScroll: true }]);
    expect(row.calls).toEqual([]);
  });

  it('reports false when every candidate is gone', () => {
    const gone = target(false);
    expect(focusFirstConnected([undefined, gone, null])).toBe(false);
    expect(gone.calls).toEqual([]);
  });
});
