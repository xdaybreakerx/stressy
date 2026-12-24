import { expect, test, type Page } from '@playwright/test';
import type { Session } from '../../src/types';
import { devServer } from './origin';

let server: Awaited<ReturnType<typeof devServer>>;
let origin: string;
test.beforeAll(async () => {
  server = await devServer();
  origin = server.url;
});
test.afterAll(async () => {
  await server?.stop();
});
test.use({ reducedMotion: 'reduce' });

async function download(page: Page, id: string): Promise<string> {
  const pending = page.waitForEvent('download');
  await page.locator(`#${id}`).focus();
  await page.keyboard.press('Enter');
  const stream = await (await pending).createReadStream();
  const chunks = [];
  for await (const chunk of stream!) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

for (const simulation of [false, true]) {
  test(`development ${simulation ? 'simulation' : 'workload'} records serving mode independently of simulation`, async ({
    page,
    request,
  }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const productionBuild = await (await request.get('/build.json')).json();
    await page.goto(`${origin}/?private=private-serving-mode-marker${simulation ? '&sim=1&timescale=600' : ''}`);
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    await page.locator('#profile').selectOption('cpu');
    await page.locator('[data-intensity=low]').click();
    await page.locator('[data-duration=custom]').click();
    await page.locator('#seconds').fill('2');
    await page.locator('#start').click();
    await expect(page.locator('#session-status')).toContainText('COMPLETE');

    const raw = await download(page, 'export');
    const record: Session = JSON.parse(raw);
    expect(record.schemaVersion).toBe(2);
    expect(record.buildId).toBe(productionBuild.buildId);
    expect(record.environment.servingMode).toBe('development');
    expect(!!record.simulation).toBe(simulation);
    expect(Object.keys(record.environment).sort()).toEqual([
      'architecture',
      'logicalProcessorHint',
      'os',
      'servingMode',
      'userAgent',
    ]);
    expect(raw).not.toContain('private-serving-mode-marker');
    expect(raw).not.toContain(origin);
    const summary = page.locator('#review-summary');
    await expect(summary).toContainText(`Recorded build ${record.buildId} · Serving mode: Development server`);
    const report = await download(page, 'export-report');
    expect(report).toContain(`build ${record.buildId}; serving mode Development server`);
    expect(report.includes('SIMULATED RUN REPORT')).toBe(simulation);
    expect(report).not.toContain('private-serving-mode-marker');
    expect(report).not.toContain(origin);
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
    await expect(page.locator('#print-report pre')).toHaveText(report);

    await page.reload();
    await expect(summary).toContainText('Serving mode: Development server');
    expect((JSON.parse(await download(page, 'export')) as Session).environment).toEqual(record.environment);
    if (!simulation) {
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.screenshot({ path: testInfo.outputPath('review-desktop.png') });
      await page.setViewportSize({ width: 320, height: 800 });
      await page.locator('html').evaluate(node => {
        node.style.fontSize = '32px';
      });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('review-narrow-enlarged.png'), fullPage: true });
    }
    expect(errors).toEqual([]);
  });
}
