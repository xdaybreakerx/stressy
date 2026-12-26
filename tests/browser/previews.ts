// Pixel-level assertions for the covered workload previews and their framing.
import { expect, type Page } from '@playwright/test';

export async function expectNeutralPresentation(page: Page) {
  const surfaces = await page.locator('.workload-presentation:visible').all();
  expect(surfaces.length, 'a visible preview surface to check').toBeGreaterThan(0);
  for (const surface of surfaces) {
    const png = (await surface.screenshot()).toString('base64');
    const result = await surface.evaluate(async (node, png) => {
      const cover = node.querySelector<HTMLElement>('.workload-cover')!;
      const style = getComputedStyle(cover),
        bounds = node.getBoundingClientRect(),
        covered = cover.getBoundingClientRect();
      const text = [...cover.querySelectorAll('p')].map(p => p.getBoundingClientRect());
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      const scaleX = image.width / bounds.width,
        scaleY = image.height / bounds.height;
      let unexpected = 0;
      // Ignore the static border and text rasterization; every other displayed pixel
      // must be the opaque neutral colour, regardless of the underlying workload.
      for (let y = Math.ceil(10 * scaleY); y < image.height - 10 * scaleY; y++)
        for (let x = Math.ceil(10 * scaleX); x < image.width - 10 * scaleX; x++) {
          const cssX = x / scaleX,
            cssY = y / scaleY;
          if (
            text.some(
              r =>
                cssX >= r.left - bounds.left - 2 &&
                cssX <= r.right - bounds.left + 2 &&
                cssY >= r.top - bounds.top - 2 &&
                cssY <= r.bottom - bounds.top + 2,
            )
          )
            continue;
          const i = (y * image.width + x) * 4;
          if (pixels[i] !== 17 || pixels[i + 1] !== 24 || pixels[i + 2] !== 35 || pixels[i + 3] !== 255) unexpected++;
        }
      const contains = [...node.querySelectorAll('canvas, video')].every(child => {
        const r = child.getBoundingClientRect();
        // Firefox's sizes can differ in the fifth decimal place between a child and its cover.
        const slack = 0.01;
        return (
          r.left >= covered.left - slack &&
          r.top >= covered.top - slack &&
          r.right <= covered.right + slack &&
          r.bottom <= covered.bottom + slack
        );
      });
      return { unexpected, contains, background: style.backgroundColor, opacity: style.opacity };
    }, png);
    expect(result).toEqual({ unexpected: 0, contains: true, background: 'rgb(17, 24, 35)', opacity: '1' });
  }
}
export async function expectDimPreview(page: Page, id: 'gpu' | 'media') {
  const surface = page.locator(`#${id}-presentation`);
  const png = (await surface.screenshot()).toString('base64');
  const result = await surface.evaluate(async (_node, png) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    const linear = (value: number) =>
      value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4;
    let maximum = 0,
      maximumLuminance = 0,
      saturatedRed = 0,
      coloured = 0;
    for (let y = 10; y < image.height - 10; y++)
      for (let x = 10; x < image.width - 10; x++) {
        const i = (y * image.width + x) * 4,
          r = pixels[i],
          g = pixels[i + 1],
          b = pixels[i + 2];
        maximum = Math.max(maximum, r, g, b);
        const sum = linear(r) + linear(g) + linear(b);
        maximumLuminance = Math.max(maximumLuminance, 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b));
        if (sum && linear(r) / sum >= 0.8) saturatedRed++;
        if (Math.max(r, g, b) > 50 && Math.max(r, g, b) - Math.min(r, g, b) >= 10) coloured++;
      }
    return { maximum, maximumLuminance, saturatedRed, coloured };
  }, png);
  expect(result.maximum).toBeGreaterThan(50); // Actual rendered/decoded output is visible.
  expect(result.maximumLuminance, `${id} displayed luminance`).toBeLessThanOrEqual(0.091); // Below .10, including transitions from black.
  expect(result.saturatedRed, `${id} red pixels`).toBe(0);
  expect(result.coloured, `${id} coloured output`).toBeGreaterThan(0);
}
export async function expectFittedPreviews(page: Page) {
  const sizes = await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('#gpu-canvas')!;
    const gpu = canvas.getBoundingClientRect(),
      gpuFrame = document.querySelector('#gpu-presentation')!.getBoundingClientRect();
    const videos = [...document.querySelectorAll<HTMLVideoElement>('#media-container video')].map(video => {
      const rect = video.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
        ratio: video.videoWidth / video.videoHeight,
      };
    });
    const media = document.querySelector('#media-presentation')!.getBoundingClientRect();
    return {
      gpu: { width: gpu.width, height: gpu.height, frameWidth: gpuFrame.width, frameHeight: gpuFrame.height },
      videos,
      media: { left: media.left, right: media.right, top: media.top, bottom: media.bottom },
      viewport: innerWidth,
      content: document.documentElement.scrollWidth,
    };
  });
  expect(Math.abs(sizes.gpu.width - sizes.gpu.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(sizes.gpu.frameWidth - sizes.gpu.width - 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(sizes.gpu.frameHeight - sizes.gpu.height - 2)).toBeLessThanOrEqual(1);
  for (const video of sizes.videos) {
    expect(video.width).toBeGreaterThan(0);
    expect(video.ratio).toBeCloseTo(16 / 9);
    expect(Math.abs(video.height - video.width / video.ratio)).toBeLessThanOrEqual(1);
  }
  if (sizes.videos.length) {
    expect(Math.abs(Math.min(...sizes.videos.map(v => v.left)) - sizes.media.left - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(sizes.media.right - Math.max(...sizes.videos.map(v => v.right)) - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(Math.min(...sizes.videos.map(v => v.top)) - sizes.media.top - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(sizes.media.bottom - Math.max(...sizes.videos.map(v => v.bottom)) - 1)).toBeLessThanOrEqual(1);
  }
  expect(sizes.content).toBeLessThanOrEqual(sizes.viewport);
}
