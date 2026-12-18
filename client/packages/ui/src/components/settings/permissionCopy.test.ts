import { describe, expect, it } from 'vitest';
import {
  changesLabel,
  syncBannerCopy,
  syncConfirmCopy,
} from './permissionCopy.ts';

describe('changesLabel', () => {
  it('pluralises', () => {
    expect(changesLabel(1)).toBe('1 change');
    expect(changesLabel(3)).toBe('3 changes');
  });
});

describe('syncBannerCopy', () => {
  it('says the channel follows the category when synced', () => {
    const c = syncBannerCopy({
      synced: true,
      channelOverrideCount: 0,
      categoryName: 'Text',
    });
    expect(c.title).toBe('Follows Text');
    expect(c.canMatch).toBe(false);
  });

  it('counts its own changes and keeps the category in play', () => {
    const c = syncBannerCopy({
      synced: false,
      channelOverrideCount: 2,
      categoryName: 'Text',
    });
    expect(c.title).toBe('Has its own permissions (2 changes)');
    expect(c.body).toContain('on top of the permissions from Text');
    expect(c.canMatch).toBe(true);
  });

  it('never claims custom overrides when there are none', () => {
    const c = syncBannerCopy({
      synced: false,
      channelOverrideCount: 0,
      categoryName: 'Text',
    });
    expect(c.title).not.toMatch(/own permissions \(/);
    expect(c.body).toContain('nothing will be removed');
    expect(c.canMatch).toBe(true);
  });
});

describe('syncConfirmCopy', () => {
  it('is destructive only when something is removed', () => {
    expect(
      syncConfirmCopy({
        channelName: 'general',
        categoryName: 'Text',
        overrideCount: 1,
      }),
    ).toMatchObject({ destructive: true });
    const none = syncConfirmCopy({
      channelName: 'general',
      categoryName: 'Text',
      overrideCount: 0,
    });
    expect(none.destructive).toBe(false);
    expect(none.body).toContain('nothing will be removed');
  });
});
