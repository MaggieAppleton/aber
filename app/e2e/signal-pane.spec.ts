import { test, expect } from '@playwright/test';

test('clicking a signal in a theme opens that signal, shows each fact once, and Back returns', async ({ page }) => {
  await page.goto('/?type=theme&item=review');
  const rows = page.locator('.pn-feed .pn-ev[data-kind="signal"]');
  await expect(rows.first()).toBeVisible();
  const gist = (await rows.first().getAttribute('data-label'))!;
  const themeName = await page.getByRole('textbox', { name: 'Theme name', exact: true }).innerText();
  await page.screenshot({ path: 'test-results/signal-pane/before-click.png' });

  await rows.first().click();
  await expect(page.locator('.pn-detail')).toHaveCount(0);
  const title = page.getByRole('textbox', { name: 'Signal gist', exact: true });
  await expect(title).toHaveText(gist);
  await expect(page).toHaveURL(/type=signal/);
  await page.screenshot({ path: 'test-results/signal-pane/after-click.png' });

  // The gist appears once on the page (the title), including in source links.
  const doc = page.locator('.tf-main .pn-doc');
  expect(await doc.getByText(gist, { exact: true }).count()).toBe(1);
  for (const link of await doc.locator('a[href]').all()) expect((await link.innerText()).trim()).not.toBe(gist);

  await page.locator('.tf-back').click();
  await expect(page.getByRole('textbox', { name: 'Theme name', exact: true })).toHaveText(themeName);
  await expect(rows.first()).toBeVisible();
});
