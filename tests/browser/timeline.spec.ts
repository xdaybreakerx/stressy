import { expect, test, type Page } from '@playwright/test';
import { OPEN_ENDED, configure, ready, stop } from './helpers';

async function dragTrace(page: Page): Promise<void> {
  const box = (await page.locator('.timeline-canvas:visible').first().boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.25, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.75, y);
  await page.mouse.up();
}

test('dragging a trace zooms a finished run but not a live one', async ({ page }) => {
  await ready(page);
  await configure(page, 'compute', OPEN_ENDED);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  const reset = page.locator('#timeline-reset');

  await dragTrace(page);
  await expect(reset).toBeHidden();

  await stop(page);
  await expect(reset).toBeHidden();
  const full = await page.locator('#timeline-range').textContent();
  await dragTrace(page);
  await expect(reset).toBeVisible();
  await page.locator('.timeline-canvas:visible').first().dblclick();
  await expect(reset).toBeHidden();
  await expect(page.locator('#timeline-range')).toHaveText(full!);
});
