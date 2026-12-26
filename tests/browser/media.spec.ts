import { expect, test } from '@playwright/test';
import { OPEN_ENDED, ready, configure, advanced, closeAdvanced, start, stop, report, waitForCounter } from './helpers';

test('four streams may progress in different polls while one frozen stream still pauses the run', async ({ page }) => {
  await ready(page);
  await configure(page, 'media', 60);
  await advanced(page);
  await page.locator('#streams').fill('4');
  await closeAdvanced(page);
  await start(page);
  await waitForCounter(page, 'media', 'playbackAdvances', 1);
  await page.evaluate(() => {
    let poll = 0;
    const videos = [...document.querySelectorAll<HTMLVideoElement>('#media-container video')];
    videos.forEach((video, i) => {
      // Deterministic observation fixture: only one clock advances per poll.
      // Keep native playback before its first end while testing observation
      // staggering; a real seek could coincide with a synthetic advance.
      video.playbackRate = 0.1;
      // No frame API is supplied to the checker.
      Object.defineProperty(video, 'currentTime', {
        configurable: true,
        get: () => {
          if (i === 0) poll++;
          return Math.floor((poll + 3 - i) / 4);
        },
        set: value =>
          Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')!.set!.call(video, value),
      });
      Object.defineProperty(video, 'getVideoPlaybackQuality', { configurable: true, value: undefined });
    });
  });
  // Staggered streams must not trip the five-second stall limit.
  await expect
    .poll(async () => (await report(page)).engines.media.counters.stream4Time || 0, { timeout: 16000 })
    .toBeGreaterThan(2);
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await page.locator('#media-view').click();
  await page.evaluate(() => {
    const video = document.querySelectorAll<HTMLVideoElement>('#media-container video')[2];
    const frozen = video.currentTime;
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => frozen,
      set: value => Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')!.set!.call(video, value),
    });
  });
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  const result = await report(page);
  expect(result.anomalies?.find(a => a.type === 'engine_stall')?.detail).toContain('Stream 3:');
  expect(result.engines.media.counters.stream3ProgressAgeMs).toBeGreaterThan(4000);
  expect(result.gaps[result.gaps.length - 1]?.reason).toContain('Stalled video streams: 3.');
  await start(page);
  await waitForCounter(page, 'media', 'decodedFrames');
  await page.evaluate(() => document.querySelectorAll<HTMLVideoElement>('#media-container video')[1].pause());
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  const paused = await report(page);
  expect(paused.anomalies?.filter(a => a.type === 'engine_stall').slice(-1)[0].detail).toContain('Stream 2:');
  expect(paused.engines.media.counters.stream2Paused).toBe(1);
  await stop(page);
});
test('media progress survives clock aliasing when frame counters continue advancing', async ({ page }) => {
  await ready(page);
  await configure(page, 'media', 12);
  await advanced(page);
  await page.locator('#streams').fill('4');
  await closeAdvanced(page);
  await start(page);
  await page.evaluate(() => {
    for (const video of document.querySelectorAll<HTMLVideoElement>('#media-container video')) {
      Object.defineProperty(video, 'currentTime', {
        configurable: true,
        get: () => 1,
        set: value =>
          Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')!.set!.call(video, value),
      });
    }
  });
  await expect(page.locator('#session-status')).toContainText('COMPLETE', { timeout: 20000 });
  const result = await report(page);
  expect(result.anomalies?.filter(a => a.engine === 'media')).toEqual([]);
  expect(result.engines.media.counters.decodedFrames).toBeGreaterThan(100);
});
test('four covered videos explicitly replay at normal ends; a replay refusal pauses with a stream error', async ({
  page,
}) => {
  await ready(page);
  await configure(page, 'media', OPEN_ENDED);
  await advanced(page);
  await page.locator('#streams').fill('4');
  await closeAdvanced(page);
  await start(page);
  // Streams repeat independently; wait for each second loop and subsequent
  // frame progress, since an end event can precede the next decoded frame.
  await expect
    .poll(
      async () => {
        const counters = (await report(page)).engines.media.counters;
        return [1, 2, 3, 4].every(i => counters[`stream${i}Loops`] >= 2 && counters[`stream${i}Frames`] > 360);
      },
      { timeout: 20000 },
    )
    .toBe(true);
  const first = await report(page);
  expect(first.anomalies).toEqual([]);
  await page.locator('#media-view').click();
  // Reject only the next natural replay, after successful visible playback.
  await page.evaluate(() => {
    const video = document.querySelectorAll<HTMLVideoElement>('#media-container video')[1];
    video.play = () => Promise.reject(new Error('Repeat refused'));
  });
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  const paused = await report(page);
  expect(paused.engines.media.error).toContain('repeat failed for stream 2: Error: Repeat refused');
  expect(paused.pauseReason).toBe('unknown_auto');
  expect(paused.anomalies?.filter(a => a.type === 'engine_error')).toHaveLength(1);
  await stop(page);
  await expect(page.locator('#media-container video')).toHaveCount(0);
});
test('a frozen media tail cannot complete cleanly and explicit Resume completes the remainder', async ({ page }) => {
  await ready(page);
  await configure(page, 'media', 4);
  await start(page);
  await waitForCounter(page, 'media', 'playbackAdvances');
  // Stop real playback after confirmed work, within five seconds of the target.
  await page.evaluate(() => document.querySelector<HTMLVideoElement>('#media-container video')!.pause());
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  const paused = await report(page);
  expect(paused.status).toBe('paused');
  expect(paused.observedActiveMs).toBeLessThan(4000);
  expect(paused.anomalies?.some(a => a.type === 'engine_stall')).toBe(true);
  expect(paused.outcome).not.toBe('completed_clean');
  await start(page, 'COMPLETE');
  const completed = await report(page);
  expect(completed.observedActiveMs).toBe(4000);
  expect(completed.engines.media.counters.playbackAdvances).toBeGreaterThan(
    paused.engines.media.counters.playbackAdvances,
  );
  expect(completed.outcome).toBe('completed_with_anomalies');
  await expect(page.locator('#media-container video')).toHaveCount(0);
});
test('media refusal becomes an initialisation error and cleans up playback', async ({ page }) => {
  await page.addInitScript(() => {
    HTMLMediaElement.prototype.play = () =>
      Promise.reject(new DOMException('Playback refused by test', 'NotAllowedError'));
  });
  await ready(page);
  await configure(page, 'media');
  await start(page, 'FAILED');
  await expect(page.locator('#new-session')).toBeEnabled();
  const result = await report(page);
  expect(result.engines.media.error).toContain('Playback refused');
  expect(await page.locator('#media-container video').count()).toBe(0);
});
