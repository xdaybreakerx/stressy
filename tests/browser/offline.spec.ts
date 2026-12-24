import { expect, test } from '@playwright/test';
import { OPEN_ENDED, ready, configure, closeAdvanced, stop, report } from './helpers';
import { testOrigin } from './origin';

test('offline reload runs cached workers and serves video byte ranges', async ({ page }) => {
  const origin = await testOrigin();
  try {
    await page.goto(origin.url);
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    await expect(page.locator('#offline-status')).toContainText('Offline assets verified');
    await page.reload();
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await origin.stop();
    await page.reload();
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    const uncachedFailed = await page.evaluate(() =>
      fetch('/not-in-cache').then(
        () => false,
        () => true,
      ),
    );
    expect(uncachedFailed).toBe(true);
    const range = await page.evaluate(async () => {
      const response = await fetch('/media/stress-pattern.mp4', { headers: { Range: 'bytes=0-63' } });
      return {
        status: response.status,
        length: (await response.arrayBuffer()).byteLength,
        range: response.headers.get('Content-Range'),
      };
    });
    expect(range.status).toBe(206);
    expect(range.length).toBe(64);
    expect(range.range).toMatch(/^bytes 0-63\//);
    await configure(page, 'combined', 5);
    await closeAdvanced(page);
    await page.locator('#start').click();
    await expect(page.locator('#session-status')).toContainText('COMPLETE');
    expect((await report(page)).engines.cpu.counters.operations).toBeGreaterThan(0);
  } finally {
    await origin.stop();
  }
});
test('a missing cached asset prevents an offline-ready claim', async ({ page }) => {
  await ready(page);
  await expect(page.locator('#offline-status')).toContainText('Offline assets verified');
  await page.evaluate(async () => {
    for (const key of await caches.keys())
      if (key.startsWith('stressy-'))
        await (await caches.open(key)).delete(new URL('/media/stress-pattern.mp4', location.href));
  });
  await page.reload();
  await expect(page.locator('#offline-status')).toContainText('Offline not ready');
  await expect(page.locator('#session-status')).toContainText('Configure a session');
});
test('an updated worker waits while a session retains its original build', async ({ page }) => {
  const origin = await testOrigin();
  try {
    await page.goto(origin.url);
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    await expect(page.locator('#offline-status')).toContainText('Offline assets verified');
    await page.reload();
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    await configure(page, 'cpu', OPEN_ENDED);
    await closeAdvanced(page);
    await page.locator('#start').click();
    await expect(page.locator('#session-status')).toContainText('RUNNING');
    const initial = await report(page);
    origin.updateWorker();
    await page.evaluate(async () => {
      await (await navigator.serviceWorker.getRegistration())!.update();
    });
    await expect
      .poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state))
      .toBe('installed');
    expect(
      await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        return registration?.active === navigator.serviceWorker.controller;
      }),
    ).toBe(true);
    await expect(page.locator('#session-status')).toContainText('RUNNING');
    const current = await report(page);
    expect(current.buildId).toBe(initial.buildId);
    await expect.poll(async () => (await report(page)).engines.cpu.counters.operations || 0).toBeGreaterThan(0);
    await stop(page);
  } finally {
    await origin.stop();
  }
});
test('Delete all retires the offline worker and online reload rebuilds a complete cache', async ({ page }) => {
  const origin = await testOrigin();
  try {
    await page.goto(origin.url);
    await expect(page.locator('#offline-status')).toContainText('Offline assets verified');
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await configure(page, 'cpu', 2);
    await page.locator('#start').click();
    await expect(page.locator('#session-status')).toContainText('COMPLETE');
    await page.locator('#sessions-open').click();
    await page.locator('#delete-all').click();
    await page.locator('#confirm-action').click();
    await expect(page.locator('#offline-status')).toContainText('Offline assets cleared');
    await expect(page.locator('#session-list')).toContainText('No local sessions retained');
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()) === undefined)).toBe(true);
    expect(await page.evaluate(async () => (await caches.keys()).filter(key => key.startsWith('stressy-')))).toEqual(
      [],
    );
    await page.reload();
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    await expect(page.locator('#offline-status')).toContainText('Offline assets verified');
    await page.reload();
    await origin.stop();
    await page.reload();
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    const range = await page.evaluate(async () => {
      const response = await fetch('/media/stress-pattern.mp4', { headers: { Range: 'bytes=0-63' } });
      return { status: response.status, length: (await response.arrayBuffer()).byteLength };
    });
    expect(range).toEqual({ status: 206, length: 64 });
    await configure(page, 'cpu', 2);
    await page.locator('#start').click();
    await expect(page.locator('#session-status')).toContainText('COMPLETE');
    expect((await report(page)).engines.cpu.counters.operations).toBeGreaterThan(0);
  } finally {
    await origin.stop();
  }
});
test('a late offline verification cannot restore readiness after Delete all', async ({ page }) => {
  await page.addInitScript(() => {
    const descriptor = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage')!;
    Object.defineProperty(MessagePort.prototype, 'onmessage', {
      ...descriptor,
      set(handler: (event: MessageEvent) => void) {
        descriptor.set!.call(this, function (this: MessagePort, event: MessageEvent) {
          if (event.data?.ready === true && typeof event.data.buildId === 'string') {
            (window as unknown as { releaseVerification: () => void }).releaseVerification = () =>
              handler.call(this, event);
          } else handler.call(this, event);
        });
      },
    });
  });
  await ready(page);
  await expect
    .poll(() =>
      page.evaluate(() => typeof (window as unknown as { releaseVerification?: () => void }).releaseVerification),
    )
    .toBe('function');
  await page.locator('#sessions-open').click();
  await page.locator('#delete-all').click();
  await page.locator('#confirm-action').click();
  await expect(page.locator('#offline-status')).toContainText('Offline assets cleared');
  await page.evaluate(() => (window as unknown as { releaseVerification: () => void }).releaseVerification());
  // Flush the port handler's promise continuation before checking its stale result.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
  await expect(page.locator('#offline-status')).toContainText('Offline assets cleared');
  await page.keyboard.press('Escape');
  await configure(page, 'cpu', 2);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('COMPLETE');
  expect((await report(page)).capabilities.offline.available).toBe(false);
});
