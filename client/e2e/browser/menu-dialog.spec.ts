import { expect, test } from '@playwright/test';

// Radix's menus and dialogs track the layers open on the page, and block
// clicks outside them, through @radix-ui/react-dismissable-layer. When a bump
// gives each its own copy, closing a dialog that a menu item opened leaves
// `pointer-events: none` on <body>, and nothing on the page takes a click.
for (const { menu, opener, button } of [
  { menu: 'right-click menu', opener: 'alice', button: 'right' },
  { menu: '"⋯" menu', opener: 'More actions for alice', button: 'left' },
] as const) {
  test(`the page takes clicks after closing a dialog opened from a ${menu}`, async ({
    page,
  }) => {
    await page.goto('/');
    await page
      .getByRole('button', { name: opener, exact: true })
      .click({ button });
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
