import { expect, test } from '@playwright/test';
import { OPEN_ENDED, ready, configure, closeAdvanced, start, stop, report } from './helpers';
import { expectNeutralPresentation } from './previews';

test('pause excludes wall time and reload recovers an interrupted checkpoint', async ({ page }) => {
  await ready(page);
  await configure(page, 'cpu', OPEN_ENDED);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  // Deliberate: real time must pass to show paused time does not advance.
  await page.waitForTimeout(1200);
  await page.locator('#pause').click();
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  const before = await report(page);
  // Deliberate: real time must pass to show paused time does not advance.
  await page.waitForTimeout(1200);
  const paused = await report(page);
  expect(paused.observedActiveMs).toBe(before.observedActiveMs);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await expect(page.locator('#checkpoint-age')).toContainText('checkpoint');
  await page.reload();
  await expect(page.locator('#session-status')).toContainText('INTERRUPTED');
  const recovered = await report(page);
  expect(recovered.status).toBe('interrupted');
  expect(recovered.endedAt).toBe(new Date(recovered.lastHeartbeatAt!).toISOString());
  expect(recovered.logs.some(log => log.kind === 'interruption')).toBe(true);
});
test('storage denial is visible while workloads and export remain available', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', {
      get() {
        throw new Error('Storage denied by test');
      },
    });
  });
  await ready(page);
  await expect(page.locator('#storage-warning')).toBeVisible();
  await configure(page);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('COMPLETE');
  const result = await report(page);
  expect(result.capabilities.storage.available).toBe(false);
  expect(result.lastCheckpointAt).toBeNull();
});
test('an unanswered persistent-storage request does not hold up startup or a run', async ({ page }) => {
  // Firefox asks the user before granting it, so the request can stay open indefinitely.
  await page.addInitScript(() => {
    Object.defineProperty(StorageManager.prototype, 'persist', {
      configurable: true,
      value: () => new Promise<boolean>(() => {}),
    });
  });
  await ready(page);
  await configure(page);
  await start(page, 'COMPLETE');
  expect((await report(page)).preflight?.find(c => c.check === 'storage persistence')?.result).toBe('warn');
});
test('unavailable GPU blocks selected profiles while CPU remains available', async ({ page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, options?: unknown) {
      return type === 'webgl2' ? null : original.call(this, type, options);
    } as typeof original;
  });
  await ready(page);
  await configure(page, 'gpu');
  await expect(page.locator('#start')).toBeDisabled();
  await configure(page, 'combined');
  await expect(page.locator('#start')).toBeDisabled();
  await expect(page.locator('#preflight-status')).toContainText('Cannot start');
  await configure(page, 'cpu');
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('COMPLETE');
  expect((await report(page)).effectiveEngines).toEqual(['cpu']);
});
test('visibility loss pauses until explicit resume without counting hidden time', async ({ page }) => {
  await ready(page);
  await configure(page, 'cpu', OPEN_ENDED);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const before = await report(page);
  // Deliberate: real time must pass to show paused time does not advance.
  await page.waitForTimeout(1200);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  expect((await report(page)).observedActiveMs).toBe(before.observedActiveMs);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await stop(page);
});
test('GPU context loss is recorded and restoration requires explicit resume', async ({ page }) => {
  await ready(page);
  await configure(page, 'gpu', OPEN_ENDED);
  // Hardware availability is not promised in CI. The unavailable path has its own
  // coverage; on available contexts this test exercises real loss/restoration.
  if (await page.locator('#start').isDisabled()) {
    await expect(page.locator('#preflight-status')).toContainText('Cannot start');
    return;
  }
  await expectNeutralPresentation(page);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await expect.poll(async () => (await report(page)).engines.gpu.counters.confirmedFences || 0).toBeGreaterThan(0);
  const extension = await page.evaluate(() => {
    const gl = (document.getElementById('gpu-canvas') as HTMLCanvasElement).getContext('webgl2')!;
    const extension = gl.getExtension('WEBGL_lose_context');
    (window as unknown as { testLoss: WEBGL_lose_context | null }).testLoss = extension;
    extension?.loseContext();
    return !!extension;
  });
  expect(extension).toBe(true);
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  await expectNeutralPresentation(page);
  expect((await report(page)).engines.gpu.error).toContain('context lost');
  await expect
    .poll(() =>
      page.evaluate(() =>
        (document.getElementById('gpu-canvas') as HTMLCanvasElement).getContext('webgl2')!.isContextLost(),
      ),
    )
    .toBe(true);
  await page.evaluate(() => {
    (window as unknown as { testLoss: WEBGL_lose_context }).testLoss.restoreContext();
  });
  await expect
    .poll(() =>
      page.evaluate(() =>
        (document.getElementById('gpu-canvas') as HTMLCanvasElement).getContext('webgl2')!.isContextLost(),
      ),
    )
    .toBe(false);
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  const confirmed = (await report(page)).engines.gpu.counters.confirmedFences;
  await closeAdvanced(page);
  await page.locator('#start').click();
  // The first completion check comes a second after resuming and also reads WebGL's
  // error flag, so wait for new confirmed work rather than a brief RUNNING status.
  await expect.poll(async () => (await report(page)).engines.gpu.counters.confirmedFences).toBeGreaterThan(confirmed);
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await stop(page);
});
