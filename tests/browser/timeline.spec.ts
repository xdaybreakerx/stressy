import { expect, test, type Page } from '@playwright/test';
import { OPEN_ENDED, configure, ready, start, stop } from './helpers';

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

  await dragTrace(page);
  await reset.click();
  await expect(reset).toBeHidden();
  await expect(page.locator('#timeline-range')).toHaveText(full!);
});

test('mark flags are drawn in the mark colour at the label size', async ({ page }) => {
  // A canvas keeps no record of its drawing, so note the styles in use for each flag.
  await page.addInitScript(() => {
    const flags: string[] = [];
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
      if (text === '⚑') flags.push(`${this.fillStyle} ${this.font}`);
      fillText.call(this, text, x, y);
    };
    Object.assign(window, { flags });
  });
  await ready(page);
  await configure(page, 'cpu', OPEN_ENDED);
  await start(page);
  await page.locator('#mark').click();
  await page.locator('#save-mark').click();
  await stop(page);
  const flags = () => page.evaluate(() => [...new Set((window as unknown as { flags: string[] }).flags)]);
  const expected = await page.evaluate(() => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--state-info');
    ctx.font = '12px sans-serif';
    return `${ctx.fillStyle} ${ctx.font}`;
  });
  await expect.poll(flags).toEqual([expected]);
});
