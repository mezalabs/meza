import { describe, expect, it } from 'vitest';
import { planSpaceRefetch } from './sync.ts';

const open = ['root', 'inbox', 'launch'];

describe('planSpaceRefetch', () => {
  it('refetches only affected open folders for the next revision', () => {
    expect(
      planSpaceRefetch(4n, open, {
        revision: 5n,
        affectedFolderIds: ['inbox', 'elsewhere'],
        spaceChanged: false,
      }),
    ).toEqual({ refetchSpace: false, folderIds: ['inbox'] });
  });

  it('refetches everything after a revision gap', () => {
    expect(
      planSpaceRefetch(4n, open, {
        revision: 7n,
        affectedFolderIds: ['inbox'],
        spaceChanged: false,
      }),
    ).toEqual({ refetchSpace: true, folderIds: open });
  });

  it('ignores revisions already seen', () => {
    expect(
      planSpaceRefetch(9n, open, {
        revision: 8n,
        affectedFolderIds: ['inbox'],
        spaceChanged: false,
      }),
    ).toEqual({ refetchSpace: false, folderIds: [] });
  });

  it('refetches the space when it was enabled or disabled', () => {
    expect(
      planSpaceRefetch(9n, open, {
        revision: 10n,
        affectedFolderIds: [],
        spaceChanged: true,
      }).refetchSpace,
    ).toBe(true);
  });

  it('treats an unknown revision as a gap', () => {
    expect(
      planSpaceRefetch(undefined, [], {
        revision: 1n,
        affectedFolderIds: [],
        spaceChanged: false,
      }).refetchSpace,
    ).toBe(true);
  });
});
