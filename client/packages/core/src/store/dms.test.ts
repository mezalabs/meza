import { beforeEach, describe, expect, it } from 'vitest';
import { useDMStore } from './dms.ts';

beforeEach(() => {
  useDMStore.getState().reset();
});

describe('DM store', () => {
  it('is loaded only once a list has arrived, even an empty one', () => {
    expect(useDMStore.getState().loaded).toBe(false);
    useDMStore.getState().setDMChannels([]);
    expect(useDMStore.getState().loaded).toBe(true);
  });

  it('reset forgets that the list was loaded', () => {
    useDMStore.getState().setDMChannels([]);
    useDMStore.getState().reset();
    expect(useDMStore.getState().loaded).toBe(false);
  });
});
