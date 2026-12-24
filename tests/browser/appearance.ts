import { expect, type Page } from '@playwright/test';

export async function setAppearance(page: Page, mode: string) {
  const toggle = page.getByRole('switch', { name: 'Dark appearance' });
  if ((await page.locator('html').getAttribute('data-theme')) !== mode) await toggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', mode);
  await expect(toggle).toHaveAttribute('aria-checked', String(mode === 'dark'));
}
