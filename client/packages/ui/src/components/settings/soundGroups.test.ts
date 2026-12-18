import { SOUND_TYPES } from '@meza/core';
import { expect, it } from 'vitest';
import { SOUND_GROUPS } from './soundGroups.ts';

it('has one switch for every sound', () => {
  const listed = SOUND_GROUPS.flatMap((g) => g.sounds.map((s) => s.type));
  expect(listed.sort()).toEqual([...SOUND_TYPES].sort());
});
