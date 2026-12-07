import { describe, expect, it } from 'vitest';
import {
  namesForDangerCheck,
  spaceNameKey,
  suggestFreeName,
  validateSpaceName,
} from './names.ts';

describe('validateSpaceName', () => {
  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['.', 'dot'],
    ['..', 'dot'],
    ['a/b', 'separator'],
    ['a\\b', 'separator'],
    ['tab\there', 'control'],
    ['x'.repeat(256), 'too-long'],
  ])('rejects %j as %s', (name, problem) => {
    expect(validateSpaceName(name)).toBe(problem);
  });

  it('accepts ordinary names, including unicode and dots inside', () => {
    expect(validateSpaceName('Launch plan v2.final.pdf')).toBeNull();
    expect(validateSpaceName('Café menu')).toBeNull();
    expect(validateSpaceName('x'.repeat(255))).toBeNull();
  });
});

describe('spaceNameKey', () => {
  it('folds case and unicode composition like the server', () => {
    expect(spaceNameKey('Café')).toBe(spaceNameKey('CAFÉ'));
  });
});

describe('suggestFreeName', () => {
  it('keeps a free name', () => {
    expect(suggestFreeName('deck.pdf', ['other.pdf'])).toBe('deck.pdf');
  });
  it('numbers a conflict before the extension', () => {
    expect(suggestFreeName('deck.pdf', ['Deck.PDF'])).toBe('deck (2).pdf');
  });
  it('continues an existing number', () => {
    expect(
      suggestFreeName('deck (2).pdf', ['deck (2).pdf', 'deck (3).pdf']),
    ).toBe('deck (4).pdf');
  });
  it('handles names without an extension and dotfiles', () => {
    expect(suggestFreeName('Notes', ['notes'])).toBe('Notes (2)');
    expect(suggestFreeName('.env', ['.env'])).toBe('.env (2)');
  });
});

describe('namesForDangerCheck', () => {
  it('checks the original filename after a rename', () => {
    expect(namesForDangerCheck('notes.txt', 'setup.exe')).toEqual([
      'notes.txt',
      'setup.exe',
    ]);
    expect(namesForDangerCheck('a.exe', 'a.exe')).toEqual(['a.exe']);
  });
});
