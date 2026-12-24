import type { Engine, EngineConfig, EngineEvent, EngineId, Capability } from '../types';

export abstract class BaseEngine implements Engine {
  abstract readonly id: EngineId;
  protected sessionId = '';
  protected running = false;
  protected listener: (event: EngineEvent) => void = () => {};
  onEvent(listener: (event: EngineEvent) => void): void {
    this.listener = listener;
  }
  protected activity(counters: Record<string, number>, progressAgeMs?: number): void {
    if (this.running)
      this.listener({ sessionId: this.sessionId, engine: this.id, kind: 'activity', counters, progressAgeMs });
  }
  protected error(message: string): void {
    this.listener({ sessionId: this.sessionId, engine: this.id, kind: 'error', message });
  }
  abstract probe(): Promise<Capability>;
  abstract start(sessionId: string, config: EngineConfig, seed: number): Promise<void>;
  abstract pause(): void;
  abstract stop(): Promise<void>;
  abstract dispose(): void;
}
