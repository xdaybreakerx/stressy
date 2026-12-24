import { setAppearance } from './appearance';
import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { Session } from '../../src/types';
import { completedRecord, configure, ready, report, seed, storedSession } from './helpers';
// Starts a short low-intensity CPU run without waiting for a particular state.
async function launch(page: Page, seconds = 3) {
  await configure(page, 'cpu', seconds);
  await page.locator('#start').click();
}
test('single-tab ownership prevents false interruption and duplicate starts', async ({ page, context }) => {
  await ready(page);
  await launch(page, 60);
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  const second = await context.newPage();
  await ready(second);
  await expect(second.locator('#start')).toBeDisabled();
  await expect(second.locator('#preflight-status')).toContainText('another tab');
  const s = await report(page);
  expect(s.status).toBe('running');
  await second.close();
  await page.locator('#stop').click();
  await page.locator('#confirm-action').click();
});

test('recipes require review before applying and carry no private metadata', async ({ page }) => {
  await ready(page);
  await page.locator('#job-ref').fill('Internal job 12');
  await page.locator('[data-intensity=extra-high]').click();
  const pending = page.waitForEvent('download');
  await page.locator('#save-recipe').click();
  const stream = await (await pending).createReadStream(),
    chunks = [];
  for await (const chunk of stream!) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  expect(raw.toString()).not.toMatch(/jobRef|notes|observation/);
  await page.locator('[data-intensity=medium]').click();
  await page.locator('#recipe-file').setInputFiles({ name: 'recipe.json', mimeType: 'application/json', buffer: raw });
  await expect(page.locator('#recipe-dialog')).toBeVisible();
  await expect(page.locator('#intensity')).toHaveValue('medium');
  await page.locator('#apply-recipe').click();
  await expect(page.locator('#intensity')).toHaveValue('extra-high');
  await page
    .locator('#recipe-file')
    .setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{"schema":"wrong"}') });
  await expect(page.locator('#error')).toContainText('schema');
});

test('recipes and reports from preset versions 1 to 3 still open with their recorded settings', async ({
  page,
  context,
}) => {
  const base = await completedRecord(page);
  await page.close();
  const p = await context.newPage();
  await p.addInitScript(() => {
    Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, get: () => 32 });
  });
  await p.goto('/build.json');
  const legacyCases = [
    { version: 1 as const, intensity: 'high' as const, workers: 8, id: 'preset-v1' },
    { version: 2 as const, intensity: 'extra-high' as const, workers: 8, id: 'preset-v2' },
    { version: 3 as const, intensity: 'extra-high' as const, workers: 16, id: 'preset-v3' },
  ];
  const records: Session[] = legacyCases.map((entry, index) => ({
    ...base,
    id: entry.id,
    jobRef: entry.id,
    startedAt: new Date(Date.parse(base.startedAt) - (3 - index) * 60_000).toISOString(),
    config: {
      ...base.config,
      presetVersion: entry.version,
      intensity: entry.intensity,
      settings: { ...base.config.settings, workers: entry.workers },
    },
  }));
  await seed(p, records);
  await p.goto('/');
  await expect(p.locator('#session-status')).toContainText('COMPLETE');
  for (const entry of legacyCases) {
    await p.locator('#sessions-open').click();
    const row = p.locator('#session-list li').filter({ hasText: entry.id });
    await row.getByRole('button', { name: 'Open', exact: true }).click();
    const exported = await report(p);
    expect(exported.config.presetVersion).toBe(entry.version);
    expect(exported.config.settings.workers).toBe(entry.workers);
  }
  await p.locator('#new-session').click();
  await p.locator('[data-intensity=extra-high]').click();
  await expect(p.locator('#workers')).toHaveValue('32');
  for (const entry of legacyCases) {
    const legacyRecipe = {
      schema: 'stressy.recipe/1',
      appVersion: '0.2.0',
      config: {
        ...base.config,
        presetVersion: entry.version,
        intensity: entry.intensity,
        settings: { ...base.config.settings, workers: entry.workers },
      },
    };
    await p.locator('#recipe-file').setInputFiles({
      name: `v${entry.version}.json`,
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(legacyRecipe)),
    });
    await expect(p.locator('#recipe-dialog')).toBeVisible();
    await p.locator('#apply-recipe').click();
    await expect(p.locator('#intensity')).toHaveValue(entry.intensity);
    await expect(p.locator('#workers')).toHaveValue(String(entry.workers));
  }
});

test('annotated history survives retention and deleting requires confirmation', async ({ page, context }) => {
  const base = await completedRecord(page);
  await page.close();
  const p = await context.newPage();
  await p.goto('/build.json');
  const records = Array.from({ length: 25 }, (_, i) => ({
    ...base,
    id: `record-${i}`,
    startedAt: new Date(Date.parse(base.startedAt) - 86400000 + i * 1000).toISOString(),
    checkpoints: [],
    anomalies: [],
    notes: i === 0 ? 'Protected note' : '',
    observation: i === 1 ? { tag: 'inconclusive' as const, setAt: 1 } : undefined,
  }));
  await seed(p, records);
  await p.goto('/');
  await expect(p.locator('#session-status')).toContainText('COMPLETE');
  await p.locator('#new-session').click();
  await launch(p);
  await expect(p.locator('#session-status')).toContainText('COMPLETE');
  await p.locator('#sessions-open').click();
  await expect(p.locator('#session-list li')).toHaveCount(22);
  await expect(p.locator('#session-list')).toContainText('inconclusive');
  const protectedRow = p.locator('#session-list li').filter({ hasText: 'inconclusive' });
  await protectedRow.getByRole('button', { name: 'Delete', exact: true }).click();
  await p.locator('#confirm-cancel').click();
  await expect(p.locator('#session-list li')).toHaveCount(22);
  await protectedRow.getByRole('button', { name: 'Delete', exact: true }).click();
  await p.locator('#confirm-action').click();
  await expect(p.locator('#session-list li')).toHaveCount(21);
});

test('older records retain their recorded build and unknown serving mode under a newer production app', async ({
  page,
  context,
}) => {
  const base = await completedRecord(page);
  await page.close();
  const p = await context.newPage();
  await p.goto('/build.json');
  const older = {
    ...base,
    id: base.id,
    buildId: 'older-source-build',
    environment: { ...base.environment, userAgent: 'Unreliable browser identity' },
  };
  delete older.environment.servingMode;
  older.capabilities.offline = { available: false, reason: 'Development mode' };
  const originalEnvironment = structuredClone(older.environment);
  await seed(p, [older]);
  await p.goto('/');
  await expect(p.locator('#review-summary')).toContainText('Recorded build older-source-build · Serving mode: Unknown');
  const exported = await report(p);
  expect(exported.environment).toEqual(originalEnvironment);
  expect(exported.buildId).toBe('older-source-build');
  const pending = p.waitForEvent('download');
  await p.locator('#export-report').click();
  const stream = await (await pending).createReadStream(),
    chunks = [];
  for await (const chunk of stream!) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString()).toContain('build older-source-build; serving mode Unknown');
  await p.reload();
  await expect(p.locator('#review-summary')).toContainText('Recorded build older-source-build · Serving mode: Unknown');
  await p.locator('#sessions-open').click();
  const row = p.locator('#session-list li').filter({ hasText: 'CPU' });
  const historyPending = p.waitForEvent('download');
  await row.getByRole('button', { name: 'Export JSON', exact: true }).click();
  const historyStream = await (await historyPending).createReadStream(),
    historyChunks = [];
  for await (const chunk of historyStream!) historyChunks.push(chunk);
  const fromHistory = JSON.parse(Buffer.concat(historyChunks).toString());
  expect(fromHistory.environment).toEqual(originalEnvironment);
  expect(fromHistory.buildId).toBe('older-source-build');
});

test('legacy migration keeps the original export and does not invent an end time', async ({ page, browser }) => {
  const base = await completedRecord(page);
  const fresh = await browser.newContext();
  const p = await fresh.newPage();
  await p.goto('/build.json');
  const legacy = { ...base, schemaVersion: 1 as const, status: 'running' as const, endedAt: null };
  delete legacy.checkpoints;
  delete legacy.anomalies;
  delete legacy.evidence;
  delete legacy.environment.servingMode;
  await seed(p, [legacy], true);
  await p.goto('/');
  await expect(p.locator('#session-status')).toContainText('INTERRUPTED');
  const exported = await report(p);
  expect(exported.endedAt).toBeNull();
  expect(exported.environment).toEqual(legacy.environment);
  await expect(p.locator('#review-summary')).toContainText('Serving mode: Unknown');
  await p.locator('#sessions-open').click();
  await expect(p.locator('#session-list li')).toHaveCount(1);
  await expect(p.locator('#session-list')).toContainText('Legacy');
  await expect(p.locator('#session-list button')).toHaveCount(1);
  await fresh.close();
});

test('terminal annotations preserve the execution heartbeat and observation exports', async ({ page }) => {
  const s = await completedRecord(page);
  await page.locator('#observation').selectOption('reproduced');
  await page.locator('#notes').fill('Fault seen at connector');
  // Notes save after a short debounce; wait for the committed record, not a fixed delay.
  await expect
    .poll(async () => {
      const stored = await storedSession(page, s.id);
      return [stored?.notes, stored?.observation?.tag];
    })
    .toEqual(['Fault seen at connector', 'reproduced']);
  const annotated = await report(page);
  expect(annotated.lastHeartbeatAt).toBe(s.lastHeartbeatAt);
  expect(annotated.observation?.tag).toBe('reproduced');
  await page.reload();
  await expect(page.locator('#notes')).toHaveValue('Fault seen at connector');
  await expect(page.locator('#observation')).toHaveValue('reproduced');
});

test('12-hour four-lane evidence renders quickly, fits 10+ anomalies and retains accessible controls', async ({
  page,
  context,
}) => {
  test.setTimeout(120000);
  const base = await completedRecord(page);
  await page.close();
  const p = await context.newPage();
  await p.goto('/build.json');
  const started = Date.parse(base.startedAt);
  const engines = ['cpu', 'gpu', 'memory', 'media'] as const;
  const rates = { cpu: 350e6, gpu: 58, memory: 50, media: 10 };
  const s: Session = {
    ...base,
    id: 'synthetic-12h',
    config: { ...base.config, profile: 'combined', durationMs: 43200000, engines: [...engines] },
    effectiveEngines: [...engines],
    observedActiveMs: 43200000,
    wallDurationMs: 43200000,
    lastHeartbeatAt: started + 43200000,
    endedAt: new Date(started + 43200000).toISOString(),
    simulation: true,
    notes: 'Synthetic rendering fixture, no physical evidence.',
    checkpoints: Array.from({ length: 4321 }, (_, i) => ({
      sessionId: 'synthetic-12h',
      t: started + i * 10000,
      activeMs: i * 10000,
      phase: 'Sustained',
      visible: true,
      wakeLock: false,
      rates,
      totals: rates,
      verifyFailures: 0,
    })),
    evidence: {
      samples: Array.from({ length: 1440 }, (_, i) => ({
        fromAt: started + i * 30000,
        toAt: started + (i + 1) * 30000,
        from: i * 30000,
        to: (i + 1) * 30000,
        phase: 'Sustained',
        rates,
        min: rates,
        max: rates,
      })),
      baselines: { Sustained: rates },
      warmupSamples: {},
      rates,
      verifyFailures: 0,
      checkpointCompactions: 0,
    },
    anomalies: Array.from({ length: 12 }, (_, i) => ({
      id: `synthetic-anomaly-${i}`,
      sessionId: 'synthetic-12h',
      t: started + i * 3600000,
      lastSeenAt: started + i * 3600000,
      type: 'fixture',
      engine: 'cpu',
      severity: i % 2 ? 'warning' : 'critical',
      detail: `Synthetic anomaly ${i}`,
      count: 1,
    })),
  };
  await seed(p, [s]);
  await p.addInitScript(() => {
    const state = { start: 0, end: 0 };
    (window as unknown as { chartTiming: typeof state }).chartTiming = state;
    const clear = CanvasRenderingContext2D.prototype.clearRect,
      fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.clearRect = function (...args: Parameters<typeof clear>) {
      if (this.canvas.classList.contains('timeline-canvas') && !state.start) state.start = performance.now();
      return clear.apply(this, args);
    };
    CanvasRenderingContext2D.prototype.fillText = function (...args: Parameters<typeof fill>) {
      const result = fill.apply(this, args);
      if (this.canvas.classList.contains('timeline-canvas')) state.end = performance.now();
      return result;
    };
  });
  await p.goto('/');
  await expect(p.locator('#session-status')).toContainText('COMPLETE');
  await expect(p.locator('.timeline-canvas').first()).toBeVisible();
  const timing = await p.evaluate(
    () => (window as unknown as { chartTiming: { start: number; end: number } }).chartTiming,
  );
  expect(timing.start).toBeGreaterThan(0);
  expect(timing.end - timing.start).toBeLessThan(1000);
  for (const theme of ['light', 'dark'])
    for (const [width, height] of [
      [1280, 640],
      [1280, 720],
      [1440, 900],
      [1728, 1117],
      [1920, 1080],
      [2560, 1440],
    ]) {
      await p.setViewportSize({ width, height });
      await setAppearance(p, theme);
      expect(await p.evaluate(() => document.documentElement.scrollHeight)).toBe(height);
      const footer = (await p.locator('.action-bar').boundingBox())!;
      for (const id of ['#notes', '#observation', '#review-anomalies']) {
        const box = (await p.locator(id).boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(footer.y);
      }
      const result = await new AxeBuilder({ page: p }).analyze();
      expect(result.violations.filter(v => ['serious', 'critical'].includes(v.impact || ''))).toEqual([]);
    }
  for (const theme of ['light', 'dark']) {
    await setAppearance(p, theme);
    await p.locator('#copy-log-window').click();
    const result = await new AxeBuilder({ page: p }).analyze();
    expect(result.violations.filter(v => ['serious', 'critical'].includes(v.impact || ''))).toEqual([]);
    await p.keyboard.press('Escape');
  }
  await p.locator('#review-anomaly-list button').first().click();
  await expect(p.locator('#anomaly-detail')).toContainText('checkpoint');
});

test('axe finds no serious or critical issues in Setup, dialogs, Running and Paused in both themes', async ({
  page,
}) => {
  await ready(page);
  const audit = async () => {
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations.filter(v => ['serious', 'critical'].includes(v.impact || ''))).toEqual([]);
  };
  for (const theme of ['light', 'dark']) {
    await setAppearance(page, theme);
    await audit();
    await page.locator('#advanced-open').click();
    await audit();
    await page.keyboard.press('Escape');
    await page.locator('#readiness-open').click();
    await audit();
    await page.keyboard.press('Escape');
    await page.locator('#unattended-open').click();
    await audit();
    await page.keyboard.press('Escape');
  }
  await launch(page, 60);
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  for (const theme of ['light', 'dark']) {
    await setAppearance(page, theme);
    await audit();
  }
  await page.locator('#pause').click();
  for (const theme of ['light', 'dark']) {
    await setAppearance(page, theme);
    await audit();
  }
  await page.locator('#run-advanced').click();
  await expect(page.locator('#workers')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.locator('#stop').focus();
  await page.keyboard.press('Space');
  await expect(page.locator('#confirm-dialog')).toBeVisible();
  await expect(page.locator('#confirm-cancel')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#stop')).toBeFocused();
});

test('three failed checkpoint writes show critical state, retry and preserve in-memory export', async ({ page }) => {
  await page.addInitScript(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'history') throw new DOMException('Test quota failure', 'QuotaExceededError');
      return original.apply(this, args);
    };
  });
  await ready(page);
  await launch(page, 60);
  // The opening saves fail at once; the third failure is the first ten-second retry.
  await expect(page.locator('#session-status')).toContainText('Checkpoints are not being saved', { timeout: 20000 });
  await expect.poll(async () => (await report(page)).engines.cpu.counters.operations || 0).toBeGreaterThan(0);
  const s = await report(page);
  expect(s.checkpointFailures).toBeGreaterThanOrEqual(3);
  expect(s.lastHeartbeatAt).toBeUndefined();
  expect(s.engines.cpu.counters.operations).toBeGreaterThan(0);
  expect(s.anomalies?.some(a => a.type === 'checkpoint_failure' && a.severity === 'critical')).toBe(true);
  await page.evaluate(() => {
    location.hash = 'writes-failed';
  });
  await page.locator('#stop').click();
  await page.locator('#confirm-action').click();
});

test('leaving Review immediately flushes notes before starting a new record', async ({ page }) => {
  const base = await completedRecord(page);
  await page.locator('#notes').fill('Keep immediate edit');
  await page.locator('#new-session').click();
  await expect(page.locator('#session-status')).toContainText('Configure a session');
  await page.locator('#sessions-open').click();
  await page.locator('#session-list li').first().getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.locator('#notes')).toHaveValue('Keep immediate edit');
  expect((await report(page)).id).toBe(base.id);
});
