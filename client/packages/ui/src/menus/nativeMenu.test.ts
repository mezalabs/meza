import { describe, expect, it } from 'vitest';
import { isTextInputType, wantsNativeMenu } from './nativeMenu.ts';

describe('wantsNativeMenu', () => {
  const none = {
    editable: false,
    selectedText: '',
    selectionUnderPointer: false,
  };

  it('leaves a plain right-click on a message to its menu', () => {
    expect(wantsNativeMenu(none)).toBe(false);
  });

  it('gives a text field the platform menu, selection or not', () => {
    // The inline message editor sits inside the message row's menu.
    expect(wantsNativeMenu({ ...none, editable: true })).toBe(true);
  });

  it('gives selected text under the pointer the platform menu', () => {
    expect(
      wantsNativeMenu({
        ...none,
        selectedText: 'copy me',
        selectionUnderPointer: true,
      }),
    ).toBe(true);
  });

  it('keeps the object menu when the selection is elsewhere', () => {
    expect(
      wantsNativeMenu({
        ...none,
        selectedText: 'in another message',
        selectionUnderPointer: false,
      }),
    ).toBe(false);
  });

  it('ignores a selection of only whitespace', () => {
    expect(
      wantsNativeMenu({
        ...none,
        selectedText: ' \n',
        selectionUnderPointer: true,
      }),
    ).toBe(false);
  });
});

describe('isTextInputType', () => {
  it('counts typed-text inputs', () => {
    for (const t of ['', 'text', 'search', 'url', 'email', 'password', 'TEXT'])
      expect(isTextInputType(t)).toBe(true);
  });

  it('leaves out inputs without text', () => {
    for (const t of ['checkbox', 'radio', 'range', 'color', 'file', 'button'])
      expect(isTextInputType(t)).toBe(false);
  });
});
