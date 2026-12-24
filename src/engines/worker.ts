import WorkloadWorker from '../workers/workload.worker?worker';
import { BaseEngine } from './base';
import type { Capability, EngineConfig } from '../types';

export class WorkerEngine extends BaseEngine {
  private workers: Worker[] = [];
  private samples = new Map<number, Record<string, number>>();
  private sampleTimes = new Map<number, number>();
  private pendingStarts = new Set<() => void>();
  constructor(readonly id: 'cpu' | 'memory') {
    super();
  }
  async probe(): Promise<Capability> {
    let worker: Worker | undefined;
    try {
      worker = new WorkloadWorker();
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Worker startup timed out.')), 3000);
        worker!.onmessage = event => {
          if (event.data.type === 'ready') {
            clearTimeout(timeout);
            resolve();
          }
        };
        worker!.onerror = () => {
          clearTimeout(timeout);
          reject(new Error('Worker startup failed.'));
        };
        worker!.postMessage({ type: 'probe', sessionId: 'probe' });
      });
      return { available: true, reason: 'Dedicated worker startup verified.' };
    } catch (error) {
      return { available: false, reason: String(error) };
    } finally {
      worker?.terminate();
    }
  }
  async start(sessionId: string, config: EngineConfig, seed: number): Promise<void> {
    this.dispose();
    this.sessionId = sessionId;
    this.running = true;
    const count = this.id === 'cpu' ? config.workers : 1;
    try {
      await Promise.all(
        Array.from(
          { length: count },
          (_, index) =>
            new Promise<void>((resolve, reject) => {
              const worker = new WorkloadWorker();
              this.workers.push(worker);
              const cancel = () => {
                clearTimeout(timeout);
                this.pendingStarts.delete(cancel);
                reject(new Error('Worker startup cancelled.'));
              };
              const timeout = setTimeout(() => {
                this.pendingStarts.delete(cancel);
                reject(new Error(`${this.id} worker did not start.`));
              }, 4000);
              this.pendingStarts.add(cancel);
              worker.onerror = () => {
                clearTimeout(timeout);
                const message = `${this.id} worker failed.`;
                reject(new Error(message));
                this.error(message);
              };
              worker.onmessageerror = () => this.error('Worker message could not be decoded.');
              worker.onmessage = ({ data }) => {
                if (data.sessionId !== this.sessionId || !this.workers.includes(worker)) return;
                if (data.type === 'started') {
                  clearTimeout(timeout);
                  this.pendingStarts.delete(cancel);
                  resolve();
                }
                if (data.type === 'error') {
                  clearTimeout(timeout);
                  reject(new Error(data.message));
                  this.error(data.message);
                }
                if (data.type === 'activity') {
                  this.samples.set(index, data.counters);
                  this.sampleTimes.set(index, performance.now());
                  if (this.samples.size < count) return;
                  const totals: Record<string, number> = {};
                  for (const values of this.samples.values())
                    for (const [key, value] of Object.entries(values)) totals[key] = (totals[key] || 0) + value;
                  // The oldest report governs, so other workers cannot mask a silent one.
                  const oldest = Math.min(...this.sampleTimes.values());
                  this.activity({ ...totals, reportingWorkers: count }, performance.now() - oldest);
                }
              };
              worker.postMessage({ type: 'start', sessionId, mode: this.id, config, seed: (seed + index) >>> 0 || 1 });
            }),
        ),
      );
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
  pause(): void {
    this.running = false;
    for (const worker of this.workers) worker.postMessage({ type: 'pause', sessionId: this.sessionId });
  }
  async stop(): Promise<void> {
    this.running = false;
    await Promise.all(
      this.workers.map(
        worker =>
          new Promise<void>(resolve => {
            const done = () => {
              clearTimeout(timeout);
              worker.removeEventListener('message', onMessage);
              worker.terminate();
              resolve();
            };
            const onMessage = (event: MessageEvent) => {
              if (event.data.sessionId === this.sessionId && event.data.type === 'stopped') done();
            };
            const timeout = setTimeout(done, 200);
            worker.addEventListener('message', onMessage);
            worker.postMessage({ type: 'stop', sessionId: this.sessionId });
          }),
      ),
    );
    this.dispose();
  }
  dispose(): void {
    this.running = false;
    for (const cancel of this.pendingStarts) cancel();
    this.pendingStarts.clear();
    for (const worker of this.workers) worker.terminate();
    this.workers = [];
    this.samples.clear();
    this.sampleTimes.clear();
  }
}
