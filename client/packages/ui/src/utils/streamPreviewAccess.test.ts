import { describe, expect, it } from 'vitest';
import {
  mayOfferStreamPreview,
  notePreviewRefused,
  PREVIEW_REFUSED_MS,
  previewRecentlyRefused,
} from './streamPreviewAccess.ts';

describe('mayOfferStreamPreview', () => {
  it('offers it to a member who can connect', () => {
    for (const isPrivate of [false, true]) {
      expect(
        mayOfferStreamPreview({ canConnect: true, canView: true, isPrivate }),
      ).toBe(true);
    }
  });

  it('offers none to a member denied Connect or timed out', () => {
    for (const isPrivate of [false, true]) {
      expect(
        mayOfferStreamPreview({ canConnect: false, canView: true, isPrivate }),
      ).toBe(false);
    }
  });

  it('offers none without View Channel, except where membership may grant it', () => {
    const denied = { canConnect: false, canView: false };
    expect(mayOfferStreamPreview({ ...denied, isPrivate: false })).toBe(false);
    expect(mayOfferStreamPreview({ ...denied, isPrivate: true })).toBe(true);
  });
});

describe('previewRecentlyRefused', () => {
  it('holds for a while, for that account and channel only', () => {
    notePreviewRefused('alice', 'staff', 1000);
    expect(previewRecentlyRefused('alice', 'staff', 1001)).toBe(true);
    expect(previewRecentlyRefused('alice', 'lounge', 1001)).toBe(false);
    expect(previewRecentlyRefused('bob', 'staff', 1001)).toBe(false);
    expect(
      previewRecentlyRefused('alice', 'staff', 1000 + PREVIEW_REFUSED_MS),
    ).toBe(false);
  });
});
