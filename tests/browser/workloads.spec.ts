import { availableParallelism } from 'node:os';
import { expect, test } from '@playwright/test';
import {
  OPEN_ENDED,
  ready,
  configure,
  advanced,
  closeAdvanced,
  start,
  stop,
  report,
  waitForCounter,
  downloadText,
} from './helpers';

test('CPU completes with observed work and exports truthful configuration', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?sim=1&timescale=600&private=private-url-marker');
  await expect(page.locator('#session-status')).toContainText('Configure a session');
  await configure(page);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('COMPLETE');
  await page.locator('#notes').fill('Local observation');
  const result = await report(page);
  expect(result.status).toBe('completed');
  expect(result.config.durationMs).toBe(4000);
  expect(result.observedActiveMs).toBe(4000);
  expect(result.engines.cpu.counters.operations).toBeGreaterThan(0);
  expect(result.notes).toBe('Local observation');
  expect(result.environment.architecture).toBe('unknown');
  expect(result.environment.servingMode).toBe('production');
  expect(result.simulation).not.toBe(true);
  expect(JSON.stringify(result)).not.toContain('private-url-marker');
  await expect(page.locator('#review-summary')).toContainText(
    `Recorded build ${result.buildId} · Serving mode: Production build`,
  );
  const textPending = page.waitForEvent('download');
  await page.locator('#export-report').click();
  const textStream = await (await textPending).createReadStream(),
    textChunks = [];
  for await (const chunk of textStream!) textChunks.push(chunk);
  expect(Buffer.concat(textChunks).toString()).toContain(`build ${result.buildId}; serving mode Production build`);
  await page.reload();
  await expect(page.locator('#review-summary')).toContainText(
    `Recorded build ${result.buildId} · Serving mode: Production build`,
  );
  expect((await report(page)).environment.servingMode).toBe('production');
  expect(result.interpretation).toContain('not a hardware diagnostic');
  expect(errors).toEqual([]);
  // Leaving Review is remembered: a later reload opens Setup, and the record stays in history.
  await page.locator('#new-session').click();
  await expect(page.locator('#app')).toHaveAttribute('data-view', 'setup');
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise(resolve => {
            const open = indexedDB.open('stressy');
            open.onsuccess = () => {
              const get = open.result.transaction('sessions').objectStore('sessions').get('latest');
              get.onsuccess = () => {
                open.result.close();
                resolve(get.result ?? null);
              };
            };
          }),
      ),
    )
    .toBeNull();
  await page.reload();
  await expect(page.locator('#session-status')).toContainText('Configure a session');
  await page.locator('#sessions-open').click();
  await expect(page.locator('#session-list li')).toHaveCount(1);
});
test('a press held across the one-second refresh still activates Start, Resume and the gaps readout', async ({
  page,
}) => {
  // WebKit drops a click when the pressed control's text node is replaced before mouseup; render() runs every second.
  const hold = async (selector: string) => {
    const box = (await page.locator(selector).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(1300);
    await page.mouse.up(); // Deliberately spans a refresh tick.
  };
  await ready(page);
  await configure(page, 'cpu', 60);
  await closeAdvanced(page);
  await hold('#start');
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await page.locator('#pause').click();
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  await hold('#start');
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await hold('#gaps-open');
  await expect(page.locator('#gaps-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await stop(page);
});
test('a 100% duty CPU worker is busy for most of the observed time despite timer clamping', async ({ page }) => {
  await ready(page);
  await configure(page, 'cpu', 4);
  await advanced(page);
  await page.locator('#workers').fill('1');
  await page.locator('#duty').fill('100');
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('COMPLETE');
  const result = await report(page);
  // Chained setTimeout(0) clamps to 4 ms after an 8 ms slice (about 63% busy); the requested duty must not be silently capped.
  expect(result.engines.cpu.counters.busyMs / result.observedActiveMs).toBeGreaterThan(0.85);
});
test('100% duty CPU workers still acknowledge Pause promptly', async ({ page }) => {
  // Long slices at 100% duty must not delay Pause; record each worker's acknowledgement time.
  await page.addInitScript(() => {
    const acks: number[] = [],
      post = Worker.prototype.postMessage;
    (window as unknown as { pauseAcks: number[] }).pauseAcks = acks;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: unknown[]) {
      if ((message as { type?: string })?.type === 'pause') {
        const sent = performance.now();
        const onAck = (event: MessageEvent) => {
          if (event.data?.type === 'paused') {
            acks.push(performance.now() - sent);
            this.removeEventListener('message', onAck);
          }
        };
        this.addEventListener('message', onAck);
      }
      return (post as (...args: unknown[]) => void).apply(this, [message, ...rest]);
    } as typeof post;
  });
  await ready(page);
  await configure(page, 'cpu', 60);
  await advanced(page);
  await page.locator('#workers').fill('2');
  await page.locator('#duty').fill('100');
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await waitForCounter(page, 'cpu', 'operations');
  await page.locator('#pause').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { pauseAcks: number[] }).pauseAcks.length)).toBe(2);
  expect(
    Math.max(...(await page.evaluate(() => (window as unknown as { pauseAcks: number[] }).pauseAcks))),
  ).toBeLessThan(500);
  await stop(page);
});
test('Extra high resolves bounded settings, allows overrides and exports the preset version', async ({ page }) => {
  await ready(page);
  await configure(page, 'cpu', 4);
  await page.locator('[data-intensity=extra-high]').click();
  for (const [id, value] of Object.entries({
    duty: '100',
    resolution: '2048',
    complexity: '128',
    passes: '4',
    memory: '256',
    streams: '4',
  })) {
    await expect(page.locator(`#${id}`)).toHaveValue(value);
  }
  const workers = await page.evaluate(() => {
    const hint = Math.floor(navigator.hardwareConcurrency || 2);
    return String(hint <= 16 ? Math.min(hint * 2, 16) : Math.min(hint, 32));
  });
  await expect(page.locator('#workers')).toHaveValue(workers);
  await page.locator('[data-intensity=high]').click();
  await expect(page.locator('#resolution')).toHaveValue('1024');
  await expect(page.locator('#streams')).toHaveValue('2');
  await page.locator('[data-intensity=extra-high]').click();
  // Verify the selection/report path without running a maximum-load fixture.
  await advanced(page);
  await page.locator('#workers').fill('1');
  await page.locator('#duty').fill('10');
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('COMPLETE');
  const result = await report(page);
  expect(result.config.intensity).toBe('extra-high');
  expect(result.config.presetVersion).toBe(4);
  expect(result.config.settings).toEqual({
    workers: 1,
    dutyCycle: 0.1,
    resolution: 2048,
    complexity: 128,
    passes: 4,
    memoryMiB: 256,
    memoryPattern: 'sequential',
    churn: false,
    streams: 4,
  });
  expect(result.effectiveEngines).toEqual(['cpu']);
  expect(result.engines.cpu.counters.operations).toBeGreaterThan(0);
});
test('Extra high scales workers above 16 threads up to 32 while High stays at 8', async ({ page }) => {
  await page.addInitScript(() => {
    let hint = 24;
    Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, get: () => hint });
    (window as unknown as { setHint: (n: number) => void }).setHint = n => {
      hint = n;
    };
  });
  await ready(page);
  for (const [hint, extraHighWorkers] of [
    [12, '16'],
    [16, '16'],
    [24, '24'],
    [32, '32'],
    [64, '32'],
  ] as const) {
    await page.evaluate(n => (window as unknown as { setHint: (v: number) => void }).setHint(n), hint);
    await page.locator('[data-intensity=extra-high]').click();
    await expect(page.locator('#workers')).toHaveValue(extraHighWorkers);
    await page.locator('[data-intensity=high]').click();
    await expect(page.locator('#workers')).toHaveValue('8');
  }
});
test('maximum 32 CPU workers keep the page responsive and Stop within a second', async ({ page }) => {
  // Extra high never starts more than two workers per thread; ten per core only shows starvation.
  test.skip(availableParallelism() < 8, '32 busy workers starve the page on a small CI machine.');
  await ready(page);
  await configure(page, 'cpu', OPEN_ENDED);
  await advanced(page);
  await page.locator('#workers').fill('32');
  await page.locator('#duty').fill('100');
  await closeAdvanced(page);
  await start(page);
  // Wait on the visible counter instead of polling downloads under 32-worker load.
  await expect(page.locator('#cpu-detail')).toHaveText(/^[1-9].*ops$/);
  await page.locator('#mark').click();
  await expect(page.locator('#mark-dialog')).toBeVisible();
  await page.locator('#mark-note').fill('Responsive at 32 workers');
  await page.locator('#save-mark').click();
  await expect(page.locator('#mark-dialog')).toBeHidden();
  const elapsed = await stop(page);
  expect(elapsed).toBeLessThan(1000);
  const result = await report(page);
  expect(result.status).toBe('stopped');
  expect(result.config.settings.workers).toBe(32);
  expect(result.engines.cpu.counters.reportingWorkers).toBe(32);
  expect(result.engines.cpu.status).toBe('stopped');
  expect(result.marks?.some(mark => mark.note === 'Responsive at 32 workers')).toBe(true);
});
test('memory verifies patterns and repeated stop/start remains usable', async ({ page }) => {
  await ready(page);
  await configure(page, 'memory', 5);
  await advanced(page);
  await page.locator('#pattern').selectOption('random');
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('COMPLETE');
  let result = await report(page);
  expect(result.engines.memory.counters.bytesVerified).toBeGreaterThan(0);
  await configure(page, 'cpu', OPEN_ENDED);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await stop(page);
  await expect(page.locator('#session-status')).toContainText('STOPPED');
  result = await report(page);
  expect(result.status).toBe('stopped');
  expect(result.engines.cpu.status).toBe('stopped');
  await expect(page.locator('#new-session')).toBeEnabled();
});
test('combined suite runs available engines and explicitly reports omissions', async ({ page }) => {
  await ready(page);
  await configure(page, 'combined', 6);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('COMPLETE');
  const result = await report(page);
  expect(result.effectiveEngines).toContain('cpu');
  expect(result.effectiveEngines).toContain('memory');
  for (const id of result.effectiveEngines) {
    expect(result.engines[id].lastActivityAt).not.toBeNull();
    expect(result.engines[id].status).toBe('stopped');
  }
  for (const id of Object.keys(result.omissions)) expect(result.effectiveEngines).not.toContain(id);
  expect(await page.locator('#media-container video').count()).toBe(0);
});
test('timers and CPU/memory activity stay visible and current during execution', async ({ page }) => {
  await ready(page);
  await configure(page, 'combined', OPEN_ENDED);
  await expect(page.locator('#hold-updates, #cpu-view, #memory-view')).toHaveCount(0);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await expect(page.locator('#cpu-detail')).toBeVisible();
  await expect(page.locator('#memory-detail')).toBeVisible();
  const before = await page.locator('#cpu-detail').textContent();
  const memoryBefore = await page.locator('#memory-detail').textContent();
  const timeBefore = await page.locator('#active-time').textContent();
  await expect(page.locator('#cpu-detail')).not.toHaveText(before!);
  await expect(page.locator('#memory-detail')).not.toHaveText(memoryBefore!);
  await expect(page.locator('#active-time')).not.toHaveText(timeBefore!);
  await page.locator('#pause').click();
  await expect(page.locator('#session-status')).toContainText('PAUSED');
  await expect(page.locator('[data-engine="cpu"] strong')).toHaveText('Paused');
  const paused = await report(page);
  // Deliberate: real time must pass to show paused time does not advance.
  await page.waitForTimeout(1200);
  expect((await report(page)).observedActiveMs).toBe(paused.observedActiveMs);
  await closeAdvanced(page);
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await stop(page);
  await expect(page.locator('#session-status')).toContainText('STOPPED');
  expect((await report(page)).status).toBe('stopped');
});
test('every configured GPU pass is shaded rather than discarded as hidden overdraw', async ({ page, browserName }) => {
  // Software rendering shades every draw, so it passes with or without blending,
  // and is slow enough to time out on Linux CI. WebKit on macOS uses the real GPU.
  test.skip(
    browserName === 'chromium' || (browserName === 'firefox' && process.platform === 'linux'),
    'Headless Chromium, and Firefox on Linux test machines, render in software.',
  );
  // Tile-based GPUs skip fragments fully covered by a later opaque draw, which
  // silently reduced three or four counted passes to one. Time the engine's own
  // context state directly, so display refresh rate cannot mask the cost.
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      const context = (original as (...a: unknown[]) => unknown).apply(this, args);
      if (this.isConnected && args[0] === 'webgl2') (window as unknown as { engineGl: unknown }).engineGl = context;
      return context;
    } as typeof original;
  });
  await ready(page);
  test.skip(!(await page.locator('#profile option[value=gpu]').isEnabled()), 'WebGL2 is unavailable on this fixture.');
  await configure(page, 'gpu', 60);
  await advanced(page);
  await page.locator('#resolution').fill('1024');
  await page.locator('#complexity').fill('128');
  await page.locator('#passes').fill('1');
  await closeAdvanced(page);
  await start(page);
  const cost = await page.evaluate(() => {
    const gl = (window as unknown as { engineGl: WebGL2RenderingContext }).engineGl;
    const program = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram;
    const pixel = new Uint8Array(4);
    const median = (passes: number) => {
      const times = [];
      for (let frame = 0; frame < 15; frame++) {
        const startedAt = performance.now();
        gl.uniform1f(gl.getUniformLocation(program, 'time'), frame);
        for (let i = 0; i < passes; i++) gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        times.push(performance.now() - startedAt);
      }
      return times.sort((a, b) => a - b)[7];
    };
    // The engine leaves its render framebuffer bound for reading only.
    gl.bindFramebuffer(gl.FRAMEBUFFER, gl.getParameter(gl.READ_FRAMEBUFFER_BINDING));
    median(1);
    return { one: median(1), eight: median(8) };
  });
  await stop(page);
  expect(cost.eight, JSON.stringify(cost)).toBeGreaterThan(cost.one * 3);
});

test('pre-flight details and the report name the graphics the same way', async ({ page }) => {
  await ready(page);
  test.skip(!(await page.locator('#profile option[value=gpu]').isEnabled()), 'WebGL2 is unavailable on this fixture.');
  await configure(page, 'gpu', 60);
  await page.locator('#readiness-open').click();
  const detail = await page.locator('#capabilities li', { hasText: 'Graphics: ' }).textContent();
  await page.locator('#readiness-dialog [data-close]').click();
  const label = detail!.split('Graphics: ')[1];
  expect(label).not.toMatch(/Not recorded|gave no name/);
  await start(page);
  await stop(page);
  expect((await report(page)).graphics).toHaveLength(1);
  expect(await downloadText(page, 'export-report')).toContain(`Graphics (as named by the browser): ${label}\n`);
});

test('a very long graphics name wraps inside the pre-flight details', async ({ page }) => {
  await page.addInitScript(() => {
    const read = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function (key: number) {
      return key === this.RENDERER ? 'x'.repeat(400) : read.call(this, key);
    };
  });
  await page.setViewportSize({ width: 390, height: 900 });
  await ready(page);
  test.skip(!(await page.locator('#profile option[value=gpu]').isEnabled()), 'WebGL2 is unavailable on this fixture.');
  await page.locator('#readiness-open').click();
  await expect(page.locator('#capabilities')).toContainText('(name cut to fit)');
  expect(await page.locator('#readiness-dialog').evaluate(d => d.scrollWidth - d.clientWidth)).toBe(0);
});
