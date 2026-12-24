import { expect, test } from '@playwright/test';
import { OPEN_ENDED, ready, configure, advanced, closeAdvanced, stop, report, timeStopFromConfirm } from './helpers';
import { expectNeutralPresentation, expectDimPreview, expectFittedPreviews } from './previews';
import { setAppearance } from './appearance';

test('preview frames fit the render and one through four videos at wide and narrow widths', async ({ page }) => {
  await ready(page);
  for (const streams of [1, 2, 3, 4]) {
    await configure(page, 'media', OPEN_ENDED);
    await advanced(page);
    await page.locator('#streams').fill(String(streams));
    await closeAdvanced(page);
    await page.locator('#start').click();
    await expect(page.locator('#session-status')).toContainText('RUNNING');
    await expect.poll(async () => (await report(page)).engines.media.counters.playbackAdvances || 0).toBeGreaterThan(0);
    for (const width of [1440, 700, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      await expectFittedPreviews(page);
    }
    await expectNeutralPresentation(page);
    await stop(page);
    await expect(page.locator('#media-container video')).toHaveCount(0);
    await expect(page.locator('#media-container')).not.toHaveAttribute('data-streams', String(streams));
  }
});
test('neutral presentation covers progressing GPU and four media streams through lifecycle changes', async ({
  page,
}) => {
  await ready(page);
  await configure(page, 'combined', OPEN_ENDED);
  await advanced(page);
  await page.locator('#streams').fill('4');
  await expectNeutralPresentation(page);
  await closeAdvanced(page);
  await page.locator('#start').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  // Focus leaves Start for the status line, so a bumped Space or Enter cannot pause the run.
  await expect(page.locator('#session-status')).toBeFocused();
  const initial = await report(page);
  if (initial.effectiveEngines.includes('media')) {
    await expect(page.locator('#media-container video')).toHaveCount(4);
    await expect.poll(async () => (await report(page)).engines.media.counters.playbackAdvances || 0).toBeGreaterThan(1);
    // That counter covers all four streams together, so one may not have started yet.
    await expect
      .poll(() =>
        page
          .locator('#media-container video')
          .evaluateAll(videos =>
            Math.min(...videos.map(video => (video as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames)),
          ),
      )
      .toBeGreaterThan(0);
    const streams = await page.locator('#media-container video').evaluateAll(videos =>
      videos.map(node => {
        const video = node as HTMLVideoElement;
        const style = getComputedStyle(video);
        return {
          paused: video.paused,
          popout: video.disablePictureInPicture,
          tabIndex: video.tabIndex,
          display: style.display,
          visibility: style.visibility,
          width: video.getBoundingClientRect().width,
        };
      }),
    );
    for (const stream of streams) {
      expect(stream.paused).toBe(false);
      expect(stream.popout).toBe(true);
      expect(stream.tabIndex).toBe(-1);
      expect(stream.display).not.toBe('none');
      expect(stream.visibility).toBe('visible');
      expect(stream.width).toBeGreaterThan(0);
    }
  }
  if (initial.effectiveEngines.includes('gpu')) {
    await expect.poll(async () => (await report(page)).engines.gpu.counters.confirmedFences || 0).toBeGreaterThan(1);
  }
  await expectNeutralPresentation(page);
  await page.locator('#pause').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  await expect(page.locator('#start')).toBeFocused();
  await expectNeutralPresentation(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await expectNeutralPresentation(page);
  if (initial.effectiveEngines.includes('media')) {
    await page
      .locator('#media-container video')
      .first()
      .evaluate(video => video.dispatchEvent(new Event('error')));
    await expect(page.locator('#session-status')).toContainText('PAUSED');
    await expect(page.locator('#media-error')).toContainText('Local media playback failed');
    await expectNeutralPresentation(page);
  }
  await page.locator('#stop').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#confirm-dialog')).toBeVisible();
  const stopElapsed = await timeStopFromConfirm(page);
  await page.locator('#confirm-action').click();
  await expect(page.locator('#session-status')).toContainText('STOPPED');
  expect(await stopElapsed()).toBeLessThan(1000);
  await expect(page.locator('#new-session')).toBeFocused();
  await expect(page.locator('#media-container video')).toHaveCount(0);
  await expectNeutralPresentation(page);
});
test('reduced motion leaves live counters current and previews covered by default', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await ready(page);
  await expect(page.locator('#hold-updates')).toHaveCount(0);
  await expectNeutralPresentation(page);
  await configure(page);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('COMPLETE');
  await expect(page.locator('#active-time')).toHaveText('00:00:04');
  expect((await report(page)).observedActiveMs).toBe(4000);
  await expect(page.locator('#cpu-detail')).toBeVisible();
  await expect(page.locator('#cpu-detail')).not.toHaveText('0.0M operations');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expectNeutralPresentation(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expectNeutralPresentation(page);
});
test('GPU and video previews toggle independently without changing live activity, with bounded colour', async ({
  page,
}) => {
  await ready(page);
  await configure(page, 'combined', OPEN_ENDED);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  const before = await report(page);
  for (const id of ['gpu', 'media'] as const) {
    if (!before.effectiveEngines.includes(id)) continue;
    await expect
      .poll(
        async () =>
          (await report(page)).engines[id].counters[id === 'gpu' ? 'confirmedFences' : 'playbackAdvances'] || 0,
      )
      .toBeGreaterThan(1);
    await page.locator(`#${id}-view`).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator(`#${id}-view`)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator(`#${id}-cover`)).toBeHidden();
    await expectDimPreview(page, id);
    await page.locator(`#${id}-view`).click();
    await expect(page.locator(`#${id}-cover`)).toBeVisible();
    await expectNeutralPresentation(page);
  }
  const after = await report(page);
  expect(after.id).toBe(before.id);
  expect(after.config).toEqual(before.config);
  expect(after.effectiveEngines).toEqual(before.effectiveEngines);
  expect(after.observedActiveMs).toBeGreaterThan(before.observedActiveMs);
  expect(after.engines.cpu.counters.operations).toBeGreaterThan(before.engines.cpu.counters.operations || 0);
  expect(after.logs.some(log => log.kind === 'presentation' && log.message.includes('GPU preview shown'))).toBe(
    before.effectiveEngines.includes('gpu'),
  );
  await page.locator('#gpu-view').click();
  await page.locator('#media-view').click();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('#gpu-view')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#media-view')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#cpu-detail')).toBeVisible();
  await expect(page.locator('#memory-detail')).toBeVisible();
  await expectNeutralPresentation(page);
  await stop(page);
  await expect(page.locator('#session-status')).toContainText('STOPPED');
  if (before.effectiveEngines.includes('gpu')) {
    // Review the output bound at maximum kernel complexity/passes with a small
    // framebuffer so this remains a short, bounded automated workload.
    await configure(page, 'gpu', OPEN_ENDED);
    await advanced(page);
    await page.locator('#resolution').fill('128');
    await page.locator('#complexity').fill('128');
    await page.locator('#passes').fill('4');
    await closeAdvanced(page);
    await page.locator('#start').click();
    await expect(page.locator('#session-status')).toContainText('RUNNING');
    await expect.poll(async () => (await report(page)).engines.gpu.counters.confirmedFences || 0).toBeGreaterThan(0);
    await page.locator('#gpu-view').click();
    await expectDimPreview(page, 'gpu');
    await stop(page);
  }
});
test('appearance defaults to the system on both pages and persists toggle overrides despite denied storage', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await ready(page);
  const toggle = page.getByRole('switch', { name: 'Dark appearance' });
  for (const path of ['/display.html', '/']) {
    await page.goto(path);
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('radio')).toHaveCount(0);
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
  }
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(toggle).toHaveAttribute('title', 'Switch to dark appearance');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.goto('/display.html');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await page.goto('/');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  // Previously stored system/invalid values both retain the implicit system default.
  for (const saved of ['system', 'invalid']) {
    await page.evaluate(value => localStorage.setItem('stressy-theme', value), saved);
    await page.reload();
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
  }
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new Error('Denied');
    };
    Storage.prototype.setItem = () => {
      throw new Error('Denied');
    };
  });
  for (const path of ['/display.html', '/']) {
    await page.goto(path);
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
  }
  await expect(page.locator('#session-status')).toContainText('Configure a session');
  await expectNeutralPresentation(page);
});
test('appearance toggle supports Enter and Space without pausing runs or changing patterns', async ({
  page,
  browserName,
}) => {
  await ready(page);
  await configure(page, 'cpu', 60);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  const toggle = page.getByRole('switch', { name: 'Dark appearance' });
  await setAppearance(page, 'light');
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  // macOS WebKit's default Tab policy skips buttons; Option-Tab includes all controls.
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(toggle).not.toBeFocused();
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Shift+Tab' : 'Shift+Tab');
  await expect(toggle).toBeFocused();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await stop(page);
  await page.goto('/display.html');
  await page.locator('#display-toggle').click();
  await toggle.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', 'gray');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
});
test('configuration help dialogs retain focus and expose authoritative ranges', async ({ page }) => {
  await ready(page);
  await page.locator('[data-duration=custom]').click();
  for (const id of ['profile', 'duration', 'intensity', 'seconds']) {
    const trigger = page.locator(`#${id}-help`);
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#help-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  }
  await advanced(page);
  for (const id of [
    'workers',
    'duty',
    'resolution',
    'complexity',
    'passes',
    'memory',
    'pattern',
    'streams',
    'churn',
    'seed',
  ]) {
    const trigger = page.locator(`#${id}-help`);
    await trigger.click();
    await expect(page.locator('#help-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  }
  await page.locator('#workers-help').click();
  await expect(page.locator('#help-content')).toContainText('Range 1–32; step 1');
  await page.keyboard.press('Escape');
  await expect(page.locator('#memory-range')).toHaveText('16–256 · step 4');
  await closeAdvanced(page);
  await expect(page.locator('#advanced-open')).toBeFocused();
});
test('Setup and every session view fit the target viewports and reflow at zoom', async ({ page }) => {
  await ready(page);
  const fit = async (ids: string[]) => {
    const { w, h } = await page.evaluate(() => ({
      w: document.documentElement.scrollWidth,
      h: document.documentElement.scrollHeight,
    }));
    expect(w).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(h).toBeLessThanOrEqual(page.viewportSize()!.height);
    const footer = (await page.locator('.action-bar').boundingBox())!;
    for (const id of ids) {
      const box = (await page.locator(id).boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(
        id === '#start' || id === '#stop' || id === '#new-session' ? page.viewportSize()!.height : footer.y,
      );
    }
  };
  for (const theme of ['light', 'dark'])
    for (const [width, height] of [
      [1280, 640],
      [1280, 720],
      [1440, 900],
      [1728, 1117],
      [1920, 1080],
      [2560, 1440],
    ]) {
      await page.setViewportSize({ width, height });
      await setAppearance(page, theme);
      await fit(['#start', '#readiness-open', '#unattended-open']);
    }
  await page.setViewportSize({ width: 1280, height: 640 });
  await configure(page, 'combined', 60);
  await page.locator('[data-intensity=extra-high]').click();
  await fit(['#start', '#readiness-open', '#seconds']);
  await page.locator('[data-intensity=low]').click();
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await fit(['#stop', '#gpu-presentation', '#media-presentation']);
  await page.locator('#pause').click();
  await fit(['#stop', '#gpu-presentation', '#media-presentation']);
  // Channels and the events column sit side by side (Bench) or stacked when narrow; they must never overlap.
  const apart = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
    a.x + a.width <= b.x + 0.5 ||
    b.x + b.width <= a.x + 0.5 ||
    a.y + a.height <= b.y + 0.5 ||
    b.y + b.height <= a.y + 0.5;
  const pane = await page.locator('.timeline-panel').boundingBox(),
    feed = await page.locator('#run-bottom').boundingBox();
  expect(apart(pane!, feed!)).toBe(true);
  const lastLane = await page.locator('.engine-card:not([hidden])').last().boundingBox();
  expect(apart(lastLane!, feed!)).toBe(true);
  expect(lastLane!.y + lastLane!.height).toBeLessThanOrEqual(pane!.y + pane!.height + 0.5);
  await stop(page);
  await fit(['#new-session', '#observation', '#notes']);
  await page.locator('#new-session').click();
  for (const width of [640, 320]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await advanced(page);
    await page.locator('#seed').focus();
    await expect(page.locator('#seed')).toBeFocused();
    await closeAdvanced(page);
  }
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '24px';
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.locator('#profile-help').click();
  await expect(page.locator('#help-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#profile-help')).toBeFocused();
});
