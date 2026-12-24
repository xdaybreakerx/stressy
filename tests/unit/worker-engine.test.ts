import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '../../src/types';
import { preset } from '../../src/profiles';

// A scriptable stand-in for the dedicated workload worker: tests decide when it
// starts, reports, fails or acknowledges stop.
class FakeWorker {
  static instances: FakeWorker[] = [];
  posted: { type: string; sessionId: string; seed?: number }[] = [];
  terminated = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  private listeners = new Set<(event: { data: unknown }) => void>();
  constructor() {
    FakeWorker.instances.push(this);
  }
  postMessage(message: { type: string; sessionId: string; seed?: number }) {
    this.posted.push(message);
  }
  addEventListener(_type: 'message', listener: (event: { data: unknown }) => void) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: 'message', listener: (event: { data: unknown }) => void) {
    this.listeners.delete(listener);
  }
  terminate() {
    this.terminated = true;
  }
  emit(data: Record<string, unknown>) {
    const sessionId = this.posted.find(m => m.type === 'start')?.sessionId;
    const event = { data: { sessionId, ...data } };
    this.onmessage?.(event);
    for (const listener of this.listeners) listener(event);
  }
}
vi.mock('../../src/workers/workload.worker?worker', () => ({ default: FakeWorker }));
const { WorkerEngine } = await import('../../src/engines/worker');

const config = (workers: number) => ({ ...preset('high', 8), workers });
const last = <T>(items: T[]): T | undefined => items[items.length - 1];
const flush = () => new Promise<void>(resolve => queueMicrotask(resolve));

describe('worker engine', () => {
  let events: EngineEvent[];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    FakeWorker.instances = [];
    events = [];
  });
  afterEach(() => vi.useRealTimers());
  const engine = (id: 'cpu' | 'memory' = 'cpu') => {
    const result = new WorkerEngine(id);
    result.onEvent(event => events.push(event));
    return result;
  };
  async function started(id: 'cpu' | 'memory', workers: number) {
    const subject = engine(id);
    const starting = subject.start('session-1', config(workers), 7);
    for (const worker of FakeWorker.instances) worker.emit({ type: 'started' });
    await starting;
    return subject;
  }

  it('starts one worker per requested CPU worker with distinct seeds, and one memory worker', async () => {
    await started('cpu', 3);
    expect(FakeWorker.instances.map(w => w.posted[0].seed)).toEqual([7, 8, 9]);
    FakeWorker.instances = [];
    await started('memory', 3);
    expect(FakeWorker.instances).toHaveLength(1);
  });

  it('reports summed activity only once every worker has reported', async () => {
    const [a, b] = (await started('cpu', 2), FakeWorker.instances);
    a.emit({ type: 'activity', counters: { operations: 10, busyMs: 5 } });
    expect(events).toHaveLength(0);
    b.emit({ type: 'activity', counters: { operations: 32, busyMs: 7 } });
    expect(last(events)).toMatchObject({
      kind: 'activity',
      counters: { operations: 42, busyMs: 12, reportingWorkers: 2 },
    });
  });

  it('reports the age of the oldest worker so other workers cannot mask a silent one', async () => {
    const [a, b] = (await started('cpu', 2), FakeWorker.instances);
    a.emit({ type: 'activity', counters: { operations: 1 } });
    b.emit({ type: 'activity', counters: { operations: 1 } });
    expect(last(events)?.progressAgeMs).toBe(0);
    vi.advanceTimersByTime(4500);
    a.emit({ type: 'activity', counters: { operations: 2 } });
    expect(last(events)).toMatchObject({ kind: 'activity', progressAgeMs: 4500 });
    b.emit({ type: 'activity', counters: { operations: 2 } });
    expect(last(events)).toMatchObject({ kind: 'activity', progressAgeMs: 0 });
  });

  it.each([3000, 4000, 4900])('does not report healthy workers as failed after a %i ms main-thread block', async ms => {
    await started('cpu', 4);
    const operations = [0, 0, 0, 0];
    const send = (i: number) =>
      FakeWorker.instances[i].emit({ type: 'activity', counters: { operations: (operations[i] += 100) } });
    // Workers report once a second, staggered. While blocked, their messages queue.
    for (let t = 0; t < 12; t++) {
      vi.advanceTimersByTime(250);
      send(t % 4);
    }
    vi.advanceTimersByTime(ms);
    for (let t = 0; t < ms / 250; t++) send(t % 4);
    expect(events.filter(event => event.kind === 'error')).toEqual([]);
    expect(last(events)?.progressAgeMs).toBe(0);
  });

  it('ignores messages carrying another session id', async () => {
    const [a] = (await started('cpu', 1), FakeWorker.instances);
    a.onmessage?.({ data: { sessionId: 'old-session', type: 'activity', counters: { operations: 99 } } });
    expect(events).toHaveLength(0);
  });

  it('rejects start and terminates every worker when one reports an error', async () => {
    const subject = engine('cpu');
    const starting = subject.start('session-1', config(3), 1);
    FakeWorker.instances[0].emit({ type: 'started' });
    FakeWorker.instances[1].emit({ type: 'error', message: 'Allocation failed' });
    await expect(starting).rejects.toThrow('Allocation failed');
    expect(FakeWorker.instances.every(w => w.terminated)).toBe(true);
    expect(last(events)).toMatchObject({ kind: 'error', message: 'Allocation failed' });
  });

  it('times out a worker that never starts and releases the others', async () => {
    const subject = engine('cpu');
    const starting = subject.start('session-1', config(2), 1);
    FakeWorker.instances[0].emit({ type: 'started' });
    const outcome = expect(starting).rejects.toThrow('cpu worker did not start.');
    vi.advanceTimersByTime(4000);
    await outcome;
    expect(FakeWorker.instances.every(w => w.terminated)).toBe(true);
  });

  it('cancels a pending start when disposed', async () => {
    const subject = engine('cpu');
    const starting = subject.start('session-1', config(1), 1);
    subject.dispose();
    await expect(starting).rejects.toThrow('Worker startup cancelled.');
  });

  it('stops promptly: on acknowledgement, or after 200 ms when a worker never answers', async () => {
    const subject = await started('cpu', 2);
    const [answers, silent] = FakeWorker.instances;
    let done = false;
    const stopping = subject.stop().then(() => (done = true));
    answers.emit({ type: 'stopped' });
    await flush();
    expect(answers.terminated).toBe(true);
    expect(done).toBe(false);
    vi.advanceTimersByTime(200);
    await stopping;
    expect(silent.terminated).toBe(true);
  });

  it('suppresses activity after pause and forwards pause to every worker', async () => {
    const subject = await started('cpu', 2);
    subject.pause();
    for (const worker of FakeWorker.instances) {
      expect(last(worker.posted)).toMatchObject({ type: 'pause', sessionId: 'session-1' });
      worker.emit({ type: 'activity', counters: { operations: 1 } });
    }
    expect(events).toHaveLength(0);
  });
});
