import { defineConfig, devices } from '@playwright/test';
const port = Number(process.env.STRESSY_TEST_PORT || 4173);
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: './tests/browser',
  // Tests spend most of their time waiting on real clocks, so they overlap well.
  // Each has its own browser storage. Locally Playwright uses half the processors.
  fullyParallel: true,
  // A stray test.only must not silently shrink the CI suite.
  forbidOnly: !!process.env.CI,
  workers: process.env.CI ? '100%' : undefined,
  timeout: 45000,
  expect: { timeout: 12000 },
  use: { baseURL, viewport: { width: 1360, height: 1100 }, trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1360, height: 1100 } } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'], viewport: { width: 1360, height: 1100 } } },
    { name: 'webkit', use: { ...devices['Desktop Safari'], viewport: { width: 1360, height: 1100 } } },
  ],
  webServer: { command: `npm run preview -- --port ${port} --strictPort`, url: baseURL, reuseExistingServer: false },
});
