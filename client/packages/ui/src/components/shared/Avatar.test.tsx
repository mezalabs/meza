import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AVATAR_COLORS,
  Avatar,
  avatarColor,
  avatarInitial,
} from './Avatar.tsx';

describe('avatarColor', () => {
  it('gives one key the same colour every time, from the palette', () => {
    expect(avatarColor('user-1')).toBe(avatarColor('user-1'));
    expect(AVATAR_COLORS).toContain(avatarColor('user-1'));
  });
  it('spreads different people over the palette', () => {
    const colours = new Set(
      Array.from({ length: 40 }, (_, i) => avatarColor(`user-${i}`)),
    );
    expect(colours.size).toBeGreaterThan(4);
  });
});

describe('avatarInitial', () => {
  it('takes the first character, emoji included', () => {
    expect(avatarInitial('sam')).toBe('S');
    expect(avatarInitial('  zoe')).toBe('Z');
    expect(avatarInitial('🎮 gamer')).toBe('🎮');
    expect(avatarInitial('')).toBe('?');
  });
});

describe('Avatar', () => {
  it('shows the initial on the person’s colour without a picture', () => {
    const html = renderToStaticMarkup(<Avatar displayName="sam" size="md" />);
    expect(html).toContain('>S<');
    expect(html).toContain(`background-color:${avatarColor('sam')}`);
  });
});
