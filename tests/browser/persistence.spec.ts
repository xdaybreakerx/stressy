// Exercises the real store against the browser's IndexedDB, which unit tests cannot.
import { expect, test } from '@playwright/test';
import type { IndexedSessionStore } from '../../src/persistence';
import type { Session } from '../../src/types';
import { devServer } from './origin';

declare global {
  interface Window {
    store: IndexedSessionStore;
    record(id: string, startedAt: number, patch?: Partial<Session>): Session;
    /** The connection the store currently holds. */
    connection(): Promise<IDBDatabase>;
  }
}

let server: Awaited<ReturnType<typeof devServer>>;
let origin: string;
test.beforeAll(async () => {
  server = await devServer();
  origin = server.url;
});
test.afterAll(async () => {
  await server?.stop();
});
test.beforeEach(async ({ page }) => {
  // A blank page of the same origin, so that the application itself does not open the database.
  await page.route(`${origin}/blank`, route => route.fulfill({ contentType: 'text/html', body: '' }));
  await page.goto(`${origin}/blank`);
  await page.evaluate(async path => {
    const { IndexedSessionStore } = (await import(path)) as typeof import('../../src/persistence');
    window.store = new IndexedSessionStore();
    window.connection = () => (window.store as unknown as { open(): Promise<IDBDatabase> }).open();
    window.record = (id, startedAt, patch = {}) =>
      ({
        id,
        schemaVersion: 2,
        startedAt: new Date(startedAt).toISOString(),
        status: 'completed',
        outcome: 'completed_clean',
        notes: '',
        logs: [],
        checkpoints: [],
        anomalies: [],
        ...patch,
      }) as unknown as Session;
  }, '/src/persistence.ts');
});

test('saving resumes after the browser closes the database connection', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { store, record, connection } = window;
    await store.save(record('run', 1000, { status: 'running' }));
    // A connection that closed without an event: the next use fails, the one after reopens.
    (await connection()).close();
    const first = await store.save(record('run', 1000, { status: 'running', notes: 'a' })).then(
      () => 'saved',
      (error: DOMException) => error.name,
    );
    await store.save(record('run', 1000, { status: 'running', notes: 'b' }));
    const afterThrow = (await store.get('run'))?.notes;
    // A connection the browser reports as closed is replaced before the next save.
    const lost = await connection();
    lost.close();
    lost.dispatchEvent(new Event('close'));
    await store.save(record('run', 1000, { status: 'running', notes: 'c' }));
    return { first, afterThrow, afterClose: (await store.get('run'))?.notes };
  });
  expect(result).toEqual({ first: 'InvalidStateError', afterThrow: 'b', afterClose: 'c' });
});

test('writes ask for strict durability and work where the option is unknown', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { store, record } = window;
    const original = IDBDatabase.prototype.transaction;
    const requested: (string | undefined)[] = [];
    IDBDatabase.prototype.transaction = function (names, mode, options) {
      if (mode === 'readwrite') requested.push(options?.durability);
      // Older Safari takes two arguments and ignores a third.
      return original.call(this, names, mode);
    };
    await store.save(record('run', 1000));
    return { requested, saved: (await store.get('run'))?.id };
  });
  expect(result).toEqual({ requested: ['strict'], saved: 'run' });
});

test('only first and final saves read the whole history, with unchanged retention', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { store, record } = window;
    for (let i = 0; i <= 20; i++) await store.save(record(`old-${i}`, 1000 + i, i === 0 ? { notes: 'keep' } : {}));
    const original = IDBObjectStore.prototype.getAll;
    let rows: number[] = [];
    IDBObjectStore.prototype.getAll = function (...args: Parameters<IDBObjectStore['getAll']>) {
      const request = original.apply(this, args);
      if (this.name === 'history') request.addEventListener('success', () => rows.push(request.result.length));
      return request;
    };
    const live = (points: number) =>
      record('run', 5000, {
        status: 'running',
        checkpoints: Array.from({ length: points }, (_, t) => ({ sessionId: 'run', t: 5000 + t })) as never,
      });
    await store.save(live(1));
    await store.save(live(2));
    await store.save(live(3));
    await store.save({ ...live(4), status: 'completed' });
    const reads = rows;
    rows = [];
    const kept = (await store.list()).map(s => s.id);
    return { reads, kept, points: (await store.get('run'))?.checkpoints?.length };
  });
  expect(result.reads).toEqual([21, 1, 1, 21]);
  // The newest twenty, plus the annotated older record; old-1 made room.
  expect(result.kept).toEqual(['run', ...Array.from({ length: 19 }, (_, i) => `old-${20 - i}`), 'old-0']);
  expect(result.points).toBe(4);
});

test('history rows carry the outcome but no evidence, and unfinished rows can be converted', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { store, record } = window;
    const anomaly = { id: 'a', sessionId: 'failed', type: 'engine_error' };
    await store.save(
      record('failed', 1000, { outcome: 'completed_with_anomalies', anomalies: [anomaly] as unknown as [] }),
    );
    await store.save(record('orphan', 2000, { status: 'running' }));
    await store.amend(row => {
      if (row.status !== 'running') return false;
      row.status = 'interrupted';
      return true;
    });
    return { rows: await store.list(), full: await store.get('failed') };
  });
  expect(result.rows.map(row => [row.id, row.status, row.outcome])).toEqual([
    ['orphan', 'interrupted', 'completed_clean'],
    ['failed', 'completed', 'completed_with_anomalies'],
  ]);
  for (const row of result.rows) {
    expect(row).not.toHaveProperty('checkpoints');
    expect(row).not.toHaveProperty('anomalies');
  }
  expect(result.full?.anomalies).toHaveLength(1);
});

test('a full history explains what to do and leaves earlier records intact', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { store, record } = window;
    for (let i = 0; i < 100; i++) await store.save(record(`noted-${i}`, 1000 + i, { notes: 'keep' }));
    const message = await store.save(record('run', 5000)).then(
      () => 'saved',
      (error: Error) => error.message,
    );
    return { message, count: (await store.list()).length };
  });
  expect(result.message).toContain('Export this run, then delete older records in Sessions');
  expect(result.count).toBe(100);
});
