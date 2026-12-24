// Imported only by development builds. No real workloads run in simulation.
import type { Clock, Controller } from './controller';
import { clearAnomaly, raiseAnomaly } from './evidence';
import type { Capability, Engine, EngineConfig, EngineEvent, EngineId } from './types';
export function simulatedClock(scale: number): Clock {
  const wall = Date.now(),
    mono = performance.now();
  return {
    scale,
    monotonic: () => (performance.now() - mono) * scale,
    wall: () => wall + (performance.now() - mono) * scale,
  };
}
export class SimulatedEngine implements Engine {
  private listener: (e: EngineEvent) => void = () => {};
  private timer?: ReturnType<typeof setInterval>;
  private sessionId = '';
  private total = 0;
  private last = 0;
  private rate = 1;
  private stalled = false;
  constructor(
    readonly id: EngineId,
    private clock: Clock,
  ) {}
  async probe(): Promise<Capability> {
    return { available: true, reason: 'SIMULATED engine; no physical workload.' };
  }
  async start(id: string, _config: EngineConfig, _seed: number): Promise<void> {
    this.dispose();
    this.sessionId = id;
    this.total = 0;
    this.last = this.clock.monotonic();
    this.rate = 1;
    this.stalled = false;
    await this.resume();
  }
  pause(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
  async resume(): Promise<void> {
    this.last = this.clock.monotonic();
    this.timer = setInterval(() => {
      const now = this.clock.monotonic(),
        delta = (now - this.last) / 1000;
      this.last = now;
      if (this.stalled) return;
      const nominal = { cpu: 350e6, gpu: 58, memory: 50 * 1048576, media: 10 }[this.id];
      this.total += nominal * delta * this.rate;
      const keys = { cpu: 'operations', gpu: 'draws', memory: 'bytesVerified', media: 'playbackAdvances' };
      this.listener({
        sessionId: this.sessionId,
        engine: this.id,
        kind: 'activity',
        counters: { [keys[this.id]]: this.total, ...(this.id === 'gpu' ? { confirmedFences: this.total } : {}) },
      });
    }, 100);
  }
  async stop(): Promise<void> {
    this.pause();
  }
  dispose(): void {
    this.pause();
  }
  onEvent(listener: (event: EngineEvent) => void): void {
    this.listener = listener;
  }
  inject(type: string): void {
    if (type === 'stall') this.stalled = true;
    else if (type === 'rate_drop') this.rate = 0.5;
    else if (type === 'context_loss' || type === 'verification_failure')
      this.listener({
        sessionId: this.sessionId,
        engine: this.id,
        kind: 'error',
        message: type === 'context_loss' ? 'SIMULATED context lost' : 'SIMULATED verification mismatch',
      });
  }
}
export function installSimulation(
  controller: Controller,
  engines: SimulatedEngine[],
  clock: Clock,
  release: () => void,
): void {
  const target = window as unknown as {
    __stressy: { inject: (type: string, engine?: EngineId) => void; crash: () => void };
  };
  target.__stressy = {
    inject(type, engine = 'cpu') {
      const session = controller.session;
      if (!session) return;
      if (type === 'gap') {
        raiseAnomaly(
          session,
          'gap',
          'warning',
          'SIMULATED execution gap; no physical evidence.',
          clock.wall(),
          undefined,
          'suspected_sleep',
        );
        controller.pause('SIMULATED suspected sleep.', undefined, 'suspected_sleep', 'suspected_sleep');
      } else if (type === 'clear') {
        clearAnomaly(session, 'rate_drop', clock.wall(), engine);
      } else {
        engines.find(e => e.id === engine)?.inject(type);
        if (type === 'rate_drop')
          raiseAnomaly(
            session,
            'rate_drop',
            'critical',
            'SIMULATED 50% rate drop.',
            clock.wall(),
            engine,
            undefined,
            session.phase,
          );
      }
    },
    crash() {
      controller.dispose();
      release();
      document.getElementById('simulation-notice')!.textContent =
        'SIMULATED CRASH · heartbeat stopped; reload to test interrupted recovery.';
    },
  };
}
