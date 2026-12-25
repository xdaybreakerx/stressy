// Shared browser-test steps. Prefer these to inline copies so a UI change is
// fixed in one place, and prefer waiting on observable state to fixed sleeps.
import { expect, type Locator, type Page } from '@playwright/test';
import type { EngineId, Session } from '../../src/types';

/** Seconds for a run the test stops itself. A shorter run can finish first on a slow machine. */
export const OPEN_ENDED = 600;

export async function ready(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#session-status')).toContainText('Configure a session');
}

/** Low intensity, custom duration; leaves Review first if a record is open. */
export async function configure(page: Page, profile = 'cpu', seconds = 4): Promise<void> {
  if (await page.locator('#new-session').isVisible()) await page.locator('#new-session').click();
  await page.locator('#profile').selectOption(profile);
  await page.locator('[data-intensity=low]').click();
  await page.locator('[data-duration=custom]').click();
  await page.locator('#seconds').fill(String(seconds));
}

export async function advanced(page: Page): Promise<void> {
  await page.locator('#advanced-open').click();
}

export async function closeAdvanced(page: Page): Promise<void> {
  await page.locator('#advanced-dialog [data-close]').click();
}

export async function start(page: Page, status = 'RUNNING'): Promise<void> {
  await page.locator('#start').click();
  await expect(page.locator('#session-status')).toContainText(status);
}

/**
 * Arms an in-page timer from the next confirmation click to the stopped state.
 * Measured in the page, so Playwright round-trips and polling do not count
 * against the one-second Stop budget. Await the returned function afterwards.
 */
export async function timeStopFromConfirm(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const status = document.getElementById('session-status')!;
    (window as unknown as { stopTiming: Promise<number> }).stopTiming = new Promise<number>(resolve => {
      let confirmedAt = 0;
      document.getElementById('confirm-action')!.addEventListener('click', () => (confirmedAt = performance.now()), {
        capture: true,
        once: true,
      });
      new MutationObserver((_, observer) => {
        if (confirmedAt && status.textContent!.includes('STOPPED')) {
          observer.disconnect();
          resolve(performance.now() - confirmedAt);
        }
      }).observe(status, { childList: true, characterData: true, subtree: true });
    });
  });
  return () => page.evaluate(() => (window as unknown as { stopTiming: Promise<number> }).stopTiming);
}

/** Confirms Stop and returns the in-page time from confirmation to the stopped state. */
export async function stop(page: Page): Promise<number> {
  await page.locator('#stop').click();
  await expect(page.locator('#confirm-cancel')).toBeFocused();
  const elapsed = await timeStopFromConfirm(page);
  await page.locator('#confirm-action').click();
  await expect(page.locator('#session-status')).toContainText('STOPPED');
  return elapsed();
}

export async function downloadText(page: Page, control: string | Locator = 'export'): Promise<string> {
  const pending = page.waitForEvent('download');
  await (typeof control === 'string' ? page.locator(`#${control}`) : control).click();
  const stream = await (await pending).createReadStream();
  const chunks = [];
  for await (const chunk of stream!) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

/** The current record as exported JSON. */
export async function report(page: Page): Promise<Session> {
  return JSON.parse(await downloadText(page));
}

/** Waits until an engine's exported counter exceeds `minimum`, instead of sleeping. */
export async function waitForCounter(page: Page, engine: EngineId, counter: string, minimum = 0): Promise<void> {
  await expect.poll(async () => (await report(page)).engines[engine].counters[counter] || 0).toBeGreaterThan(minimum);
}

/** Reads a session record as committed to IndexedDB (history store). */
export async function storedSession(page: Page, id: string): Promise<Session | undefined> {
  return page.evaluate(
    id =>
      new Promise<Session | undefined>((resolve, reject) => {
        const open = indexedDB.open('stressy');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction('history').objectStore('history').get(id);
          get.onsuccess = () => {
            open.result.close();
            resolve(get.result);
          };
          get.onerror = () => reject(get.error);
        };
      }),
    id,
  );
}

/** Writes records directly to IndexedDB, as an earlier build or another tab would have. */
export async function seed(page: Page, records: Session[], legacy = false): Promise<void> {
  await page.evaluate(
    async ({ records, legacy }) => {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('stressy', legacy ? 1 : 2);
        request.onupgradeneeded = () => {
          const db = request.result;
          db.createObjectStore('sessions');
          if (!legacy) {
            db.createObjectStore('history', { keyPath: 'id' });
            for (const name of ['checkpoints', 'anomalies']) {
              const s = db.createObjectStore(name, { keyPath: name === 'checkpoints' ? ['sessionId', 't'] : 'id' });
              s.createIndex('sessionId', 'sessionId');
            }
          }
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result,
            tx = db.transaction(
              legacy ? ['sessions'] : ['sessions', 'history', 'checkpoints', 'anomalies'],
              'readwrite',
            );
          for (const r of records) {
            if (legacy) {
              tx.objectStore('sessions').put(r, 'latest');
            } else {
              const { checkpoints = [], anomalies = [], ...metadata } = r;
              tx.objectStore('history').put(metadata);
              for (const p of checkpoints) tx.objectStore('checkpoints').put(p);
              for (const a of anomalies) tx.objectStore('anomalies').put(a);
            }
          }
          if (!legacy)
            tx.objectStore('sessions').put({ id: records[records.length - 1].id, schemaVersion: 2 }, 'latest');
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    },
    { records, legacy },
  );
}

/** A real, short, completed CPU record to use as a template for seeded data. */
export async function completedRecord(page: Page): Promise<Session> {
  await ready(page);
  await configure(page, 'cpu', 3);
  await start(page, 'COMPLETE');
  return report(page);
}
