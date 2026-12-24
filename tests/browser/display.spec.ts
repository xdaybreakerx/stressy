import { setAppearance } from './appearance';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { testOrigin } from './origin';
import { OPEN_ENDED } from './helpers';

async function ready(page: Page) {
  await page.goto('/display.html');
  await expect(page.locator('#display-toggle')).toHaveText('Show pattern');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'true');
}
async function show(page: Page) {
  await page.locator('#display-toggle').click();
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
}
async function sample(page: Page, points: [number, number][]) {
  const bounds = (await page.locator('#display-surface').boundingBox())!;
  const png = (await page.locator('#display-surface').screenshot()).toString('base64');
  return page.evaluate(
    async ({ png, points, width }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const scale = image.width / width;
      return points.map(([x, y]) => [
        ...context.getImageData(Math.floor((x + 1) * scale), Math.floor((y + 1) * scale), 1, 1).data,
      ]);
    },
    { png, points, width: bounds.width },
  );
}
function monochrome(pixels: number[][]): number[][] {
  // WebKit can dither CSS gradients by one channel code value even well away
  // from edges. Preserve shape/contrast checks without claiming calibration.
  return pixels.map(([r, g, b, a]) => {
    expect(a).toBe(255);
    const value = r < 128 ? 0 : 255;
    for (const channel of [r, g, b]) expect(Math.abs(channel - value)).toBeLessThanOrEqual(1);
    return [value, value, value, a];
  });
}

test('both pages share the header layout and Sessions navigation opens local history', async ({ page }) => {
  const headerLayout = () =>
    page.locator('.header').evaluate(header => {
      const box = (node: Element) => {
        const r = node.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      };
      return ['.brand', '#sessions-open', '#display-open', '.header-tools', '.local', '#theme'].map(selector => ({
        selector,
        text: header.querySelector(selector)!.textContent,
        box: box(header.querySelector(selector)!),
      }));
    });
  for (const [width, height] of [
    [1280, 800],
    [640, 800],
    [320, 800],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    const expected = await headerLayout();
    await ready(page);
    expect(await headerLayout()).toEqual(expected);
    await expect(page.locator('#display-open')).toHaveAttribute('aria-current', 'page');
  }
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '32px';
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.goto('/');
  await expect(page.locator('#session-status')).toContainText('Configure a session');
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '32px';
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await ready(page);
  await page.locator('#sessions-open').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#sessions-dialog')).toBeVisible();
  await expect(page.locator('#session-list')).toContainText('No local sessions retained.');
  await page.keyboard.press('Escape');
  await expect(page.locator('#sessions-open')).toBeFocused();
  await expect(page.locator('#session-status')).toContainText('Configure a session');
  expect(new URL(page.url()).hash).toBe('');
});

test('static fills and patterns render exact local colours independently of theme', async ({ page }) => {
  await ready(page);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await expect(page.locator('#display-pattern option')).toHaveCount(9);
  for (const [id, colour] of Object.entries({
    gray: [128, 128, 128, 255],
    white: [255, 255, 255, 255],
    black: [0, 0, 0, 255],
    red: [255, 0, 0, 255],
    green: [0, 255, 0, 255],
    blue: [0, 0, 255, 255],
  })) {
    await page.locator('#display-pattern').selectOption(id);
    if ((await page.locator('#display-toggle').textContent()) === 'Show pattern') await show(page);
    await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', id);
    await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
    expect(
      await sample(page, [
        [10, 10],
        [120, 120],
      ]),
    ).toEqual([colour, colour]);
  }
  await setAppearance(page, 'dark');
  expect(await sample(page, [[10, 10]])).toEqual([[0, 0, 255, 255]]);
  await page.locator('#display-pattern').selectOption('checkerboard');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', 'checkerboard');
  const checker = monochrome(
    await sample(page, [
      [20, 20],
      [84, 20],
      [20, 84],
      [84, 84],
    ]),
  );
  expect(checker[0]).toEqual(checker[3]);
  expect(checker[1]).toEqual(checker[2]);
  expect(checker[0]).not.toEqual(checker[1]);
  expect(checker).toEqual(
    expect.arrayContaining([
      [0, 0, 0, 255],
      [255, 255, 255, 255],
    ]),
  );
  for (const id of ['horizontal', 'vertical']) {
    await page.locator('#display-pattern').selectOption(id);
    await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
    await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', id);
    const points: [number, number][] =
      id === 'horizontal'
        ? [
            [10, 1],
            [10, 10],
            [10, 33],
          ]
        : [
            [1, 10],
            [10, 10],
            [33, 10],
          ];
    expect(monochrome(await sample(page, points))).toEqual([
      [0, 0, 0, 255],
      [255, 255, 255, 255],
      [0, 0, 0, 255],
    ]);
  }
  await expect(page.locator('canvas,video')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('direct changes keep the current pattern visible, coalesce rapid input and cancel on Hide', async ({ page }) => {
  await ready(page);
  await show(page);
  await page.evaluate(() => {
    const surface = document.querySelector<HTMLElement>('#display-surface')!;
    const transitions = [{ at: performance.now(), pattern: surface.dataset.pattern, covered: false }];
    (window as unknown as { transitions: typeof transitions }).transitions = transitions;
    new MutationObserver(() =>
      transitions.push({
        at: performance.now(),
        pattern: surface.dataset.pattern,
        covered: surface.dataset.covered === 'true',
      }),
    ).observe(surface, { attributes: true, attributeFilter: ['data-covered', 'data-pattern'] });
    for (const value of ['white', 'red', 'green']) {
      const selector = document.querySelector<HTMLSelectElement>('#display-pattern')!;
      selector.value = value;
      selector.dispatchEvent(new Event('change'));
    }
  });
  await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', 'gray');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', 'green');
  await page.locator('#display-pattern').selectOption('blue');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', 'blue');
  const transitions = await page.evaluate(
    () => (window as unknown as { transitions: { at: number; pattern: string; covered: boolean }[] }).transitions,
  );
  expect(transitions.map(t => t.pattern)).toEqual(['gray', 'green', 'blue']);
  expect(transitions.every(t => !t.covered)).toBe(true);
  expect(transitions[2].at - transitions[1].at).toBeGreaterThanOrEqual(990);
  await page.locator('#display-pattern').selectOption('white');
  await page.locator('#display-toggle').click();
  // Deliberate: wait past the one-second change limit to show nothing is revealed.
  await page.waitForTimeout(1100);
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'true');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', 'blue');
  await show(page);
  await page.locator('#display-toggle').click();
  await page.locator('#display-toggle').click();
  await page.keyboard.press('Escape');
  // Deliberate: wait past the one-second change limit to show nothing is revealed.
  await page.waitForTimeout(1100);
  await expect(page.locator('#display-toggle')).toHaveText('Show pattern');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'true');
  await page.locator('#display-toggle').click();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  // Deliberate: wait past the one-second change limit to show nothing is revealed.
  await page.waitForTimeout(1100);
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'true');
  await expect(page.locator('#display-toggle')).toHaveText('Show pattern');
});

test('keyboard navigation wraps, preserves select keys and covers on reduced motion or reload', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await ready(page);
  await page.locator('#display-previous').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#display-pattern')).toHaveValue('vertical');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#display-pattern')).toHaveValue('gray');
  await page.keyboard.down('ArrowRight');
  await page.keyboard.down('ArrowRight');
  await page.keyboard.up('ArrowRight');
  await expect(page.locator('#display-pattern')).toHaveValue('white');
  // Platforms differ in whether a select changes on ArrowLeft, so check that the
  // page leaves the key to the control rather than the resulting value.
  await page.locator('#display-pattern').focus();
  await page.evaluate(() =>
    window.addEventListener('keydown', e => (document.body.dataset.keyHandled = String(e.defaultPrevented)), {
      once: true,
    }),
  );
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('body')).toHaveAttribute('data-key-handled', 'false');
  await page.locator('#display-toggle').focus();
  await page.keyboard.press('Space');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'true');
  await show(page);
  await page.reload();
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'true');
  await page.locator('#display-exit').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#session-status')).toContainText('Configure a session');
});

test('display entry never navigates a live run and commits Review annotations before leaving', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#session-status')).toContainText('Configure a session');
  await expect(page.locator('#display-open')).toBeVisible();
  await page.locator('#profile').selectOption('cpu');
  await page.locator('[data-intensity=low]').click();
  await page.locator('[data-duration=custom]').click();
  await page.locator('#seconds').fill(String(OPEN_ENDED));
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText('RUNNING');
  await expect(page.locator('#display-open')).toBeHidden();
  await page.locator('#pause').click();
  await expect(page.locator('#display-open')).toBeHidden();
  await page.locator('#stop').click();
  await page.locator('#confirm-action').click();
  await expect(page.locator('#display-open')).toBeVisible();
  await page.locator('#notes').fill('Display review pending');
  await page.locator('#display-open').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Display inspection' })).toBeVisible();
  await page.locator('#display-exit').click();
  await expect(page.locator('#notes')).toHaveValue('Display review pending');
});

test('direct entry and both pages navigate and reload with the origin shut down', async ({ page }) => {
  const origin = await testOrigin();
  try {
    await page.goto(`${origin.url}/display.html?inspection=1`);
    await expect(page.locator('#display-offline')).toContainText('Offline assets verified');
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await origin.stop();
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Display inspection' })).toBeVisible();
    await show(page);
    await page.locator('#sessions-open').click();
    await expect(page.locator('#sessions-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#sessions-open')).toBeFocused();
    await expect(page.locator('#session-status')).toContainText('Configure a session');
    await page.locator('#display-open').click();
    await expect(page.getByRole('heading', { level: 1, name: 'Display inspection' })).toBeVisible();
    await page.reload();
    await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'true');
    // Some hosts rewrite page links to extensionless paths.
    await page.goto(`${origin.url}/display`);
    await expect(page.locator('h1')).toHaveText('Display inspection');
    expect(
      await page.evaluate(() =>
        fetch('/not-cached').then(
          () => false,
          () => true,
        ),
      ),
    ).toBe(true);
  } finally {
    await origin.stop();
  }
});

test('windowed controls reflow, retain focus and have no serious or critical axe findings', async ({ page }) => {
  await ready(page);
  for (const theme of ['light', 'dark']) {
    await setAppearance(page, theme);
    for (const [width, height] of [
      [1440, 900],
      [1280, 800],
      [1366, 768],
      [640, 800],
      [320, 800],
    ]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      for (const id of [
        '#display-exit',
        '#sessions-open',
        '#display-open',
        '#theme',
        '#display-pattern',
        '#display-previous',
        '#display-next',
        '#display-toggle',
      ]) {
        await page.locator(id).focus();
        await expect(page.locator(id)).toBeFocused();
      }
    }
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations.filter(v => ['serious', 'critical'].includes(v.impact || ''))).toEqual([]);
  }
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '32px';
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const icon = (await page.locator('#theme svg').boundingBox())!,
    toggle = (await page.locator('#theme').boundingBox())!;
  expect(icon.width).toBeGreaterThanOrEqual(16);
  expect(icon.height).toBeGreaterThanOrEqual(16);
  expect(icon.x).toBeGreaterThanOrEqual(toggle.x);
  expect(icon.y).toBeGreaterThanOrEqual(toggle.y);
  expect(icon.x + icon.width).toBeLessThanOrEqual(toggle.x + toggle.width);
  expect(icon.y + icon.height).toBeLessThanOrEqual(toggle.y + toggle.height);
  await page.locator('#display-toggle').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
  await page.keyboard.press('Escape');
  await expect(page.locator('#display-toggle')).toBeFocused();
});

test('prefixed full screen preserves the pattern and restores focus; rejection and absence preserve windowed inspection', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', { configurable: true, value: undefined });
    Object.defineProperty(Document.prototype, 'exitFullscreen', { configurable: true, value: undefined });
    let active: Element | undefined;
    Object.defineProperty(Document.prototype, 'webkitFullscreenElement', { configurable: true, get: () => active });
    Object.defineProperty(HTMLElement.prototype, 'webkitRequestFullscreen', {
      configurable: true,
      value: function (this: HTMLElement) {
        active = this;
        document.dispatchEvent(new Event('webkitfullscreenchange'));
      },
    });
    Object.defineProperty(Document.prototype, 'webkitExitFullscreen', {
      configurable: true,
      value: function () {
        active = undefined;
        document.dispatchEvent(new Event('webkitfullscreenchange'));
      },
    });
  });
  await ready(page);
  await show(page);
  await page.locator('#display-fullscreen').click();
  await expect(page.locator('#display-fullscreen-next')).toBeFocused();
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
  await page.setViewportSize({ width: 320, height: 800 });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => {
      document.documentElement.dataset.theme = value;
    }, theme);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await expect(page.locator('#display-fullscreen-next')).toBeVisible();
    await expect(page.locator('#display-fullscreen-exit')).toBeVisible();
  }
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '32px';
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.locator('#display-fullscreen-exit').click();
  await expect(page.locator('#display-fullscreen')).toBeFocused();
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
  await page.locator('#display-fullscreen').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'true');
  await expect(page.locator('#display-fullscreen')).toHaveText('Full screen');
  await expect(page.locator('#display-exit')).toBeVisible();
  await page.addInitScript(() => {
    Object.defineProperty(HTMLElement.prototype, 'webkitRequestFullscreen', {
      configurable: true,
      value: () => Promise.reject(new Error('Denied')),
    });
  });
  await page.reload();
  await page.locator('#display-fullscreen').click();
  await expect(page.locator('#display-fullscreen-error')).toContainText('Continue in this window');
  await show(page);
  await page.addInitScript(() => {
    Object.defineProperty(HTMLElement.prototype, 'webkitRequestFullscreen', { configurable: true, value: undefined });
  });
  await page.reload();
  await expect(page.locator('#display-fullscreen')).toBeDisabled();
  await show(page);
});

test('native full screen exposes only one compact footer and preserves direct pattern changes', async ({ page }) => {
  await ready(page);
  const control = page.locator('#display-fullscreen');
  if (await control.isDisabled()) {
    await expect(control).toHaveText('Full screen unavailable');
    return;
  }
  // Entering from covered is an explicit request to show the selected pattern.
  await control.click();
  await expect
    .poll(
      async () =>
        (await page.locator('#display-page').getAttribute('data-fullscreen')) === 'true' ||
        (await page.locator('#display-fullscreen-error').isVisible()),
    )
    .toBe(true);
  if (await page.locator('#display-fullscreen-error').isVisible()) {
    await show(page);
    return;
  }
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
  await expect(page.locator('#display-fullscreen-next')).toBeFocused();
  for (const selector of [
    '.header',
    '.display-heading',
    '.display-guidance',
    '.display-controls',
    '.display-caption',
    '.display-status',
    '.display-footer',
  ])
    await expect(page.locator(selector)).toBeHidden();
  const sizes = await page.evaluate(() => {
    const root = document.querySelector('#display-page')!.getBoundingClientRect(),
      surface = document.querySelector('#display-surface')!.getBoundingClientRect(),
      footer = document.querySelector('.display-fullscreen-footer')!.getBoundingClientRect();
    return {
      root: { width: root.width, height: root.height },
      surface: { width: surface.width, height: surface.height },
      footer: { height: footer.height, bottom: footer.bottom },
      bottom: root.bottom,
    };
  });
  expect(sizes.surface).toEqual(sizes.root);
  expect(sizes.footer.height).toBeLessThanOrEqual(56);
  expect(sizes.footer.bottom).toEqual(sizes.bottom);
  await page.locator('#display-fullscreen-next').click();
  await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', 'white');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
  await expect(page.locator('#display-fullscreen-pattern')).toHaveText('White · 2 / 9');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#display-surface')).toHaveAttribute('data-pattern', 'black');
  for (const id of ['#display-fullscreen-next', '#display-fullscreen-exit']) {
    await page.locator(id).focus();
    await expect(page.locator(id)).toBeFocused();
  }
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter(v => ['serious', 'critical'].includes(v.impact || ''))).toEqual([]);
  await page.locator('#display-fullscreen-exit').click();
  await expect(control).toBeFocused();
  await expect(page.locator('#display-surface')).toHaveAttribute('data-covered', 'false');
});
