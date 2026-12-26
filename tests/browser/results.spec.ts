// How results are worded and derived, and the controls around them.
import { expect, test, type Page } from '@playwright/test';
import { advanced, closeAdvanced, configure, downloadText, ready, start, stop } from './helpers';

/** Grants a wake lock and lets a test report a memory verification mismatch from the real worker channel. */
async function instrument(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: async () => ({ release: async () => {}, addEventListener() {} }) },
    });
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: any, ...rest: any[]) {
      if (message?.type === 'start' && message.mode === 'memory')
        (window as any).failMemory = () =>
          this.onmessage!(
            new MessageEvent('message', {
              data: { type: 'error', sessionId: message.sessionId, message: 'Test verification mismatch' },
            }),
          );
      return (post as (...args: any[]) => void).apply(this, [message, ...rest]);
    } as typeof post;
  });
}
const band = (page: Page) => page.locator('.state-band');

test('a short run says the slowdown check did not run, and Review identifies the job', async ({ page }) => {
  await instrument(page);
  await ready(page);
  await configure(page, 'cpu', 3);
  await page.locator('#job-ref').fill('Bench 7');
  await start(page, 'COMPLETE');
  const note = 'slowdown check not run (needs over 15 min)';
  await expect(page.locator('#session-status')).toContainText(note);
  await expect(band(page)).toHaveAttribute('data-state', 'info');
  await expect(page.locator('#view-title')).toHaveText('Run review');
  const summary = page.locator('#review-summary');
  await expect(summary).toContainText(note);
  await expect(summary).toContainText('Bench 7');
  await expect(summary).toContainText('Started');
  await expect(page.locator('#checkpoint-age')).toBeHidden();
  await expect(page.locator('#local-clock')).toBeHidden();
  await expect(page.locator('#wake-status')).toHaveText('Screen wake lock released.');
  const text = await downloadText(page, 'export-report');
  expect(text).toContain(`Note: ${note}`);
  expect(text).toMatch(/Started: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d\d:\d\d/);
  expect(text).toContain('of 0:00:03 planned');
  await page.locator('#sessions-open').click();
  await expect(page.locator('#session-list li').first()).toContainText('Bench 7');
});

test('a verification failure outranks the pause it causes, through to Review', async ({ page }) => {
  await instrument(page);
  await ready(page);
  await configure(page, 'memory', 60);
  await start(page);
  await page.evaluate(() => (window as any).failMemory());
  await expect(page.locator('#session-status')).toHaveText('⛔ PAUSED · Memory verification failed');
  await expect(band(page)).toHaveAttribute('data-state', 'crit');
  await expect(page.locator('#pause-banner')).toHaveAttribute('data-state', 'crit');
  await expect(page).toHaveTitle('⚠ Memory verification failed · Stressy');
  await expect(page.locator('[data-engine="memory"] .engine-error')).toHaveText('Test verification mismatch');
  await stop(page);
  await expect(page.locator('#session-status')).toContainText('Memory verification failed');
  await expect(band(page)).toHaveAttribute('data-state', 'crit');
  await expect(page).toHaveTitle('⚠ Memory verification failed · Stressy');
});

test('after Start focus avoids Pause, single keys do nothing and paused rows show no rate change', async ({ page }) => {
  await ready(page);
  await configure(page, 'cpu', 60);
  await page.locator('#start').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await expect(page.locator('#session-status')).toBeFocused();
  await expect(page.locator('#view-title')).toHaveText('Current run');
  for (const key of ['Space', 'Enter', 'm']) await page.keyboard.press(key);
  await expect(page.locator('#mark-dialog')).toBeHidden();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await page.locator('#pause').click();
  await expect(page.locator('#start')).toBeFocused();
  await expect(page.locator('[data-engine="cpu"] .lane-delta')).toHaveText('—');
  await expect(page.locator('[data-engine="cpu"] .lane-rate')).toHaveText('—');
  await page.keyboard.press('Enter');
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await expect(page.locator('#session-status')).toBeFocused();
  await stop(page);
  await expect(page.locator('#session-status')).not.toContainText('COMPLETE');
  await expect(band(page)).toHaveAttribute('data-state', 'info');
});

test('invalid settings disable Start with a reason in the field units', async ({ page }) => {
  await ready(page);
  await configure(page, 'cpu', 60);
  await page.locator('#seconds').fill('');
  const startButton = page.locator('#start'),
    reason = page.locator('#start-reason');
  await expect(startButton).toBeDisabled();
  await expect(startButton).not.toContainText('NaN');
  await expect(reason).toHaveText('Custom duration: enter a whole number from 1 to 86400 seconds.');
  await expect(startButton).toHaveAttribute('aria-describedby', 'start-reason');
  await expect(page.locator('#seconds')).toHaveAttribute('aria-invalid', 'true');
  await page.locator('#seconds').fill('60');
  await expect(startButton).toBeEnabled();
  await expect(reason).toBeHidden();
  await advanced(page);
  await page.locator('#duty').fill('5');
  await expect(page.locator('#advanced-reason')).toHaveText('CPU duty cycle: enter a whole number from 10 to 100 %.');
  await expect(page.locator('#duty')).toHaveAttribute('aria-describedby', 'duty-range advanced-reason');
  await closeAdvanced(page);
  await expect(startButton).toBeDisabled();
});

test('a new session keeps the chosen settings, clears preparation ticks and offers the same recipe', async ({
  page,
}) => {
  await ready(page);
  await configure(page, 'cpu', 2);
  await advanced(page);
  await page.locator('#duty').fill('55');
  await closeAdvanced(page);
  await page.locator('#unattended-open').click();
  await page.locator('#ack-power').check();
  await page.keyboard.press('Escape');
  await start(page, 'COMPLETE');
  await expect(page.locator('#same-recipe')).toBeVisible();
  await page.locator('#new-session').click();
  await expect(page.locator('#intensity')).toHaveValue('low');
  await expect(page.locator('#ack-power')).not.toBeChecked();
  await page.locator('#unattended-open').click();
  await page.locator('#ack-power').check();
  await page.keyboard.press('Escape');
  await start(page, 'COMPLETE');
  await page.locator('#same-recipe').click();
  // The tick is cleared in the same step as the recipe is applied.
  await expect(page.locator('#ack-power')).not.toBeChecked();
  await expect(page.locator('#seconds')).toHaveValue('2');
  await expect(page.locator('#duty')).toHaveValue('55');
  await expect(page.locator('#start')).toBeFocused();
});

test('run controls stay on screen when narrow or short without hiding the end of the page', async ({ page }) => {
  await ready(page);
  await configure(page, 'combined', 60);
  if (await page.locator('#start').isDisabled()) await configure(page, 'cpu', 60);
  await start(page);
  for (const [width, height] of [
    [320, 568],
    [683, 384],
    [1366, 560],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => scrollTo(0, 0));
    for (const id of ['#pause', '#stop']) await expect(page.locator(id)).toBeInViewport({ ratio: 1 });
    const bar = (await page.locator('.action-bar').boundingBox())!;
    expect(bar.height).toBeLessThan(height / 3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // At the end of the page the bar sits after the content rather than over it.
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    const end = (await page.locator('.action-bar').boundingBox())!,
      meta = (await page.locator('.footer-meta').boundingBox())!;
    expect(meta.y + meta.height).toBeLessThanOrEqual(end.y + 0.5);
  }
  // At 400% zoom the bar scrolls with the page instead of covering it.
  await page.setViewportSize({ width: 320, height: 200 });
  await expect(page.locator('.action-bar')).toHaveCSS('position', 'static');
  await page.setViewportSize({ width: 1280, height: 720 });
  await stop(page);
});

test('the anomaly clicked during a run is shown in the log, and focus survives the run ending', async ({ page }) => {
  await instrument(page);
  await ready(page);
  await configure(page, 'memory', 6);
  await start(page);
  await page.evaluate(() => (window as any).failMemory());
  await start(page);
  await page.locator('#anomaly-list button').first().click();
  await expect(page.locator('#log-anomaly-detail')).toContainText('verification failure');
  await page.locator('#notes').focus();
  await expect(page.locator('#session-status')).toContainText('COMPLETE', { timeout: 20000 });
  await expect(page.locator('#notes')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#new-session')).toBeFocused();
  await expect(page.locator('#review-notes-home #notes')).toBeVisible();
});

test('opening Sessions twice at once lists each record once', async ({ page }) => {
  await ready(page);
  await configure(page, 'cpu', 2);
  await start(page, 'COMPLETE');
  await page.evaluate(() => {
    // The storage estimate is read after the rows are added, so two reads mean both listings are done.
    const estimate = navigator.storage.estimate.bind(navigator.storage);
    Object.assign(window, { listings: 0 });
    navigator.storage.estimate = () => {
      (window as unknown as { listings: number }).listings++;
      return estimate();
    };
    const open = document.querySelector<HTMLButtonElement>('#sessions-open')!;
    open.click();
    open.click();
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { listings: number }).listings)).toBe(2);
  await expect(page.locator('#session-list li')).toHaveCount(1);
});

test('dialogs name their action, show errors and keep focus after deleting', async ({ page }) => {
  await ready(page);
  for (let i = 0; i < 2; i++) {
    await configure(page, 'cpu', 2);
    await start(page, 'COMPLETE');
  }
  await page.locator('#sessions-open').click();
  await expect(page.locator('#session-list li p').first()).toContainText('slowdown check not run (needs over 15 min)');
  await page.locator('#delete-all').click();
  await expect(page.locator('#confirm-title')).toHaveText('Delete all local data?');
  await expect(page.locator('#confirm-action')).toHaveText('Delete all');
  await page.locator('#confirm-cancel').click();
  await page.locator('#session-list li').last().getByRole('button', { name: 'Delete', exact: true }).click();
  await page.locator('#confirm-action').click();
  await expect(page.locator('#session-list li')).toHaveCount(1);
  await expect(page.locator('#session-list li button').first()).toBeFocused();
  // A file dropped while a modal dialog is open reports its problem inside that dialog.
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File(['{}'], 'bad.json', { type: 'application/json' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: data, cancelable: true }));
  });
  await expect(page.locator('#sessions-dialog .dialog-error')).toContainText('Open Setup before importing');
  await page.keyboard.press('Escape');
  await expect(page.locator('#sessions-dialog .dialog-error')).toHaveCount(0);
});

test('checklist and log window default to the likely OS, switch cleanly, and copy runnable commands or all three', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const copied: string[] = [];
    (window as any).__copied = copied;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: { platform: 'Windows' } });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copied.push(value);
        },
      },
    });
  });
  await ready(page);
  await page.locator('#unattended-open').click();
  const checklist = page.locator('#unattended-dialog');
  await expect(checklist).not.toContainText('Safari');
  await expect(checklist.locator('[data-os-switch="sleep"][data-os="windows"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(checklist.locator('[data-os-item="sleep"][data-os="windows"]')).toBeVisible();
  await expect(checklist.locator('[data-os-item="sleep"][data-os="macos"]')).toBeHidden();
  await expect(checklist.locator('[data-os-item="sleep"][data-os="linux"]')).toBeHidden();
  await checklist.locator('[data-os-switch="sleep"][data-os="macos"]').click();
  await checklist.getByRole('button', { name: 'Copy macOS keep-awake command' }).click();
  await checklist.locator('[data-os-switch="sleep"][data-os="linux"]').click();
  await checklist.getByRole('button', { name: 'Copy Linux keep-awake command' }).click();
  await checklist.locator('[data-os-switch="sleep"][data-os="windows"]').click();
  await page.keyboard.press('Escape');

  await configure(page, 'cpu', 2);
  await start(page, 'COMPLETE');
  await page.locator('#copy-log-window').click();
  const logDialog = page.locator('#log-window-dialog');
  await expect(logDialog).toBeVisible();
  const range = (await page.locator('#log-window-range').textContent())!;
  const match = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) to (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) \(local time\)$/.exec(range);
  expect(match).not.toBeNull();
  const [, from, to] = match!;
  await expect(logDialog.locator('[data-os-switch="log"][data-os="windows"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(logDialog.locator('[data-os-item="log"][data-os="windows"]')).toBeVisible();
  await expect(logDialog.locator('[data-os-item="log"][data-os="macos"]')).toBeHidden();
  await logDialog.getByRole('button', { name: 'Copy Windows log command' }).click();
  await logDialog.locator('[data-os-switch="log"][data-os="macos"]').click();
  await logDialog.getByRole('button', { name: 'Copy macOS log command' }).click();
  await logDialog.locator('[data-os-switch="log"][data-os="linux"]').click();
  await logDialog.getByRole('button', { name: 'Copy Linux log command' }).click();
  await page.locator('#copy-log-all').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#copy-log-window')).toBeFocused();

  const copied = await page.evaluate(() => (window as any).__copied as string[]);
  expect(copied).toEqual([
    'caffeinate -dims',
    'systemd-inhibit --what=sleep:idle sleep infinity',
    `Get-WinEvent -FilterHashtable @{LogName='System','Application'; StartTime=[datetime]'${from}'; EndTime=[datetime]'${to}'}`,
    `log show --start '${from}' --end '${to}'`,
    `journalctl --since '${from}' --until '${to}'`,
    [
      `${from} to ${to} (local time)`,
      'macOS (Terminal):',
      `log show --start '${from}' --end '${to}'`,
      'Windows (PowerShell):',
      `Get-WinEvent -FilterHashtable @{LogName='System','Application'; StartTime=[datetime]'${from}'; EndTime=[datetime]'${to}'}`,
      'Linux (terminal):',
      `journalctl --since '${from}' --until '${to}'`,
    ].join('\n'),
  ]);
});

test('unknown OS shows all three systems in the checklist and log window', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { configurable: true, value: '' });
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'CustomBrowser/1.0' });
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });
  });
  await ready(page);
  await page.locator('#unattended-open').click();
  const checklist = page.locator('#unattended-dialog');
  await expect(checklist.locator('[data-os-switch="sleep"][data-os="all"]')).toHaveAttribute('aria-pressed', 'true');
  for (const os of ['macos', 'windows', 'linux'])
    await expect(checklist.locator(`[data-os-item="sleep"][data-os="${os}"]`)).toBeVisible();
  await page.keyboard.press('Escape');
  await configure(page, 'cpu', 2);
  await start(page, 'COMPLETE');
  await page.locator('#copy-log-window').click();
  const logDialog = page.locator('#log-window-dialog');
  await expect(logDialog.locator('[data-os-switch="log"][data-os="all"]')).toHaveAttribute('aria-pressed', 'true');
  for (const os of ['macos', 'windows', 'linux'])
    await expect(logDialog.locator(`[data-os-item="log"][data-os="${os}"]`)).toBeVisible();
});
