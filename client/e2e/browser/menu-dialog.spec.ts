import { expect, type Page, test } from '@playwright/test';

// Radix's menus and dialogs track the layers open on the page, and block
// clicks outside them, through @radix-ui/react-dismissable-layer. When a bump
// gives each its own copy, closing a dialog that a menu item opened leaves
// `pointer-events: none` on <body>, and nothing on the page takes a click.
const surfaces: Record<string, (page: Page) => Promise<void>> = {
  'right-click menu': (page) =>
    page
      .getByRole('button', { name: 'alice', exact: true })
      .click({ button: 'right' }),
  '"⋯" menu': (page) =>
    page.getByRole('button', { name: 'More actions for alice' }).click(),
};

for (const [name, openMenu] of Object.entries(surfaces)) {
  test(`the page takes clicks after closing a dialog opened from a ${name}`, async ({
    page,
  }) => {
    await page.goto('/');
    await openMenu(page);
    await page.getByRole('menuitem', { name: 'Kick alice' }).click();

    const dialog = page.getByRole('dialog', { name: 'Kick Member' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();

    await page.getByRole('button', { name: 'Page clicks: 0' }).click();
    await expect(
      page.getByRole('button', { name: 'Page clicks: 1' }),
    ).toBeVisible();
  });
}
