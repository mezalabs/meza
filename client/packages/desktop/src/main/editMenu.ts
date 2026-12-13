import {
  app,
  Menu,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import { type EditMenuItem, editMenuItems } from './editMenuItems.js';

function template(
  contents: WebContents,
  items: EditMenuItem[],
): MenuItemConstructorOptions[] {
  return items.map((item): MenuItemConstructorOptions => {
    switch (item.kind) {
      case 'suggestion':
        return {
          label: item.word,
          click: () => contents.replaceMisspelling(item.word),
        };
      case 'add-to-dictionary':
        return {
          label: 'Add to Dictionary',
          click: () =>
            contents.session.addWordToSpellCheckerDictionary(item.word),
        };
      case 'role':
        return { role: item.role };
      default:
        return { type: 'separator' };
    }
  });
}

/** Gives every webContents the edit menu. Call before creating any window. */
export function installEditMenu(): void {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('context-menu', (_e, params) => {
      const items = editMenuItems(params);
      if (items.length === 0) return;
      Menu.buildFromTemplate(template(contents, items)).popup();
    });
  });
}
