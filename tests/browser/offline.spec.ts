import { expect, test } from '@playwright/test';
import { preset, PRESET_VERSION, requestedEngines } from '../../src/profiles';
import type { Session } from '../../src/types';
import { OPEN_ENDED, ready, configure, seed, start, stop, report, waitForCounter } from './helpers';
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
    await start(page, 'COMPLETE');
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
    await start(page);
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
    await waitForCounter(page, 'cpu', 'operations');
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
    await start(page, 'COMPLETE');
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
    await start(page, 'COMPLETE');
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
  await start(page, 'COMPLETE');
  expect((await report(page)).capabilities.offline.available).toBe(false);
});
test('upgrading a cached PREVIEW build clears the badge on both pages, preserves saved runs and keeps preview controls', async ({
  browser,
}) => {
  let legacy = true;
  let sawLegacyPages = 0;
  const origin = await testOrigin((pathname, body) => {
    if (!legacy) return body;
    if (pathname === '/sw.js')
      return Buffer.from(body.toString().replace(/const BUILD = "([^"]+)";/, 'const BUILD = "preview-old";'));
    if (pathname === '/index.html' || pathname === '/display.html') {
      const html = body.toString();
      const marked = html.replace('</span>stressy</a>', '</span>stressy<span class="beta">PREVIEW</span></a>');
      if (marked !== html) sawLegacyPages++;
      return Buffer.from(marked);
    }
    return body;
  });
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(origin.url);
    await expect(page.locator('.brand .beta')).toHaveText('PREVIEW');
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    expect(await page.evaluate(() => caches.has('stressy-preview-old'))).toBe(true);
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await expect(page.locator('.brand .beta')).toHaveText('PREVIEW');
    await page.goto(`${origin.url}/display.html`);
    await expect(page.locator('.brand .beta')).toHaveText('PREVIEW');
    expect(sawLegacyPages).toBeGreaterThanOrEqual(2);

    const savedAt = '2026-12-24T09:00:00.000Z';
    const settings = preset('low', 4);
    const saved: Session = {
      schemaVersion: 2,
      id: 'saved-before-upgrade',
      appVersion: '0.1.0',
      buildId: 'preview-old',
      config: {
        profile: 'cpu',
        presetVersion: PRESET_VERSION,
        durationMs: 60000,
        intensity: 'low',
        seed: 20261008,
        engines: requestedEngines('cpu'),
        settings,
      },
      effectiveEngines: ['cpu'],
      omissions: {},
      capabilities: {
        cpu: { available: true, reason: 'Worker ready' },
        gpu: { available: false, reason: 'Not requested' },
        memory: { available: false, reason: 'Not requested' },
        media: { available: false, reason: 'Not requested' },
        storage: { available: true, reason: 'IndexedDB ready' },
        offline: { available: true, reason: 'Cached' },
        wakeLock: { available: false, reason: 'Not requested' },
      },
      status: 'completed',
      outcome: 'completed_clean',
      startedAt: savedAt,
      endedAt: '2026-12-24T09:01:00.000Z',
      lastCheckpointAt: '2026-12-24T09:01:00.000Z',
      observedActiveMs: 60000,
      wallDurationMs: 60000,
      phase: 'cpu',
      engines: {
        cpu: { status: 'stopped', lastActivityAt: savedAt, counters: { operations: 1000 } },
        gpu: { status: 'omitted', lastActivityAt: null, counters: {} },
        memory: { status: 'omitted', lastActivityAt: null, counters: {} },
        media: { status: 'omitted', lastActivityAt: null, counters: {} },
      },
      gaps: [],
      logs: [],
      truncatedLogs: 0,
      notes: 'Retained across worker upgrade',
      environment: {
        userAgent: 'Test',
        logicalProcessorHint: 4,
        os: 'unknown',
        architecture: 'unknown',
        servingMode: 'production',
      },
      interpretation: 'Saved fixture for upgrade regression test.',
      jobRef: 'Saved before upgrade',
    };
    await seed(page, [saved]);

    // Publish the current build while the old tab remains open; the new worker waits.
    legacy = false;
    await page.goto(origin.url);
    await expect(page.locator('.brand .beta')).toHaveText('PREVIEW');
    await page.evaluate(async () => {
      await (await navigator.serviceWorker.getRegistration())!.update();
    });
    await expect
      .poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state))
      .toBe('installed');
    await page.close();

    // Closing the old tab allows the new worker to activate and clear the stale cache.
    const upgraded = await context.newPage();
    await upgraded.goto(origin.url);
    await expect(upgraded.locator('#offline-status')).toContainText('Offline assets verified');
    await expect
      .poll(() => upgraded.evaluate(async () => (await caches.keys()).filter(key => key.startsWith('stressy-'))))
      .not.toContain('stressy-preview-old');
    await expect(upgraded.locator('.brand')).toHaveText('sstressy');
    await expect(upgraded.locator('.brand .beta')).toHaveCount(0);
    await expect(upgraded.locator('#version')).toHaveText(/^v\d+\.\d+\.\d+$/);
    await expect(upgraded.locator('#previews-toggle')).toHaveText('Previews: off');
    await expect(upgraded.locator('#gpu-view')).toHaveText('Show GPU preview');
    await expect(upgraded.locator('#media-view')).toHaveText('Show video preview');
    await upgraded.locator('#sessions-open').click();
    await expect(upgraded.locator('#session-list')).toContainText('Saved before upgrade');
    await upgraded.keyboard.press('Escape');

    await upgraded.goto(`${origin.url}/display.html`);
    await expect(upgraded.locator('#display-offline')).toContainText('Offline assets verified');
    await expect(upgraded.locator('.brand')).toHaveText('sstressy');
    await expect(upgraded.locator('.brand .beta')).toHaveCount(0);
    await expect(upgraded.locator('#display-version')).not.toContainText(/preview/i);

    await origin.stop();
    await upgraded.reload();
    await expect(upgraded.locator('.brand')).toHaveText('sstressy');
    await expect(upgraded.locator('#display-toggle')).toHaveText('Show pattern');
    await upgraded.goto(origin.url);
    await expect(upgraded.locator('.brand')).toHaveText('sstressy');
    await expect(upgraded.locator('#offline-status')).toContainText('Offline assets verified');
    await upgraded.locator('#sessions-open').click();
    await expect(upgraded.locator('#session-list')).toContainText('Saved before upgrade');
  } finally {
    await context.close();
    await origin.stop();
  }
});
