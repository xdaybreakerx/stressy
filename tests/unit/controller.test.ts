import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Controller } from '../../src/controller';
import {
  ENGINE_IDS,
  type Capabilities,
  type Engine,
  type EngineConfig,
  type EngineEvent,
  type EngineId,
  type HistoryRecord,
  type RunConfig,
  type Session,
} from '../../src/types';
import { preset, requestedEngines } from '../../src/profiles';
import type { SessionStore } from '../../src/persistence';
import { MediaProgress, type MediaSample } from '../../src/engines/media-progress';

class FakeEngine implements Engine {
  listener = (_event: EngineEvent) => {};
  id: EngineId;
  paused = false;
  stopped = false;
  starts = 0;
  fail = false;
  sessionId = '';
  constructor(id: EngineId) {
    this.id = id;
  }
  async probe() {
    return { available: true, reason: 'test' };
  }
  async start(sessionId: string, _config: EngineConfig, _seed: number) {
    this.starts++;
    this.sessionId = sessionId;
    if (this.fail) throw new Error('Injected failure');
    this.paused = this.stopped = false;
  }
  pause() {
    this.paused = true;
  }
  async resume() {
    this.paused = false;
  }
  async stop() {
    this.stopped = true;
  }
  dispose() {
    this.stopped = true;
  }
  onEvent(listener: (event: EngineEvent) => void) {
    this.listener = listener;
  }
  activity(operations = 10, sessionId = this.sessionId) {
    this.listener({ sessionId, engine: this.id, kind: 'activity', counters: { operations } });
  }
}
class FakeStore implements SessionStore {
  saved?: Session;
  history: Session[] = [];
  failure = false;
  async probe() {}
  async save(session: Session) {
    if (this.failure) throw new Error('Quota exceeded');
    this.saved = structuredClone(session);
    this.history.push(structuredClone(session));
  }
  async latest() {
    return this.saved && structuredClone(this.saved);
  }
  async amend(_change: (record: HistoryRecord) => boolean) {}
}
const capabilities = (): Capabilities =>
  Object.fromEntries(
    [...ENGINE_IDS, 'storage', 'wakeLock', 'offline'].map(id => [id, { available: true, reason: 'verified' }]),
  ) as Capabilities;
const config = (profile: RunConfig['profile'] = 'cpu'): RunConfig => ({
  profile,
  presetVersion: 1,
  durationMs: 60000,
  intensity: 'low',
  seed: 10,
  engines: requestedEngines(profile),
  settings: preset('low', 8),
});
describe('session coverage and recovery', () => {
  let engines: FakeEngine[], store: FakeStore, controller: Controller, now: number, wall: number;
  beforeEach(() => {
    vi.useFakeTimers();
    now = 0;
    wall = Date.UTC(2026, 9, 8);
    engines = ENGINE_IDS.map(id => new FakeEngine(id));
    store = new FakeStore();
    controller = new Controller(
      engines,
      store,
      { monotonic: () => now, wall: () => wall },
      { appVersion: 'test', buildId: 'test' },
    );
  });
  afterEach(() => {
    controller.dispose();
    vi.useRealTimers();
  });
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  function advance(ms: number, activity = true) {
    now += ms;
    wall += ms;
    if (activity) for (const engine of engines) engine.activity();
    controller.tick();
  }
  it.each(['development', 'production', 'unknown'] as const)(
    'retains recorded %s serving mode through checkpoints and restore',
    async servingMode => {
      await controller.start(config(), capabilities(), false, { servingMode });
      expect(controller.report()?.environment.servingMode).toBe(servingMode);
      expect(store.saved?.environment.servingMode).toBe(servingMode);
      controller.dispose();
      await controller.restore();
      expect(controller.report()?.environment.servingMode).toBe(servingMode);
      expect(store.saved?.environment.servingMode).toBe(servingMode);
      expect(controller.report()?.environment.os).toBe('unknown');
      expect(controller.report()?.environment.architecture).toBe('unknown');
    },
  );
  it.each([1, 2] as const)(
    'keeps schema-%s provenance unknown rather than rewriting it on restore',
    async schemaVersion => {
      await controller.start(config(), capabilities());
      expect(controller.report()?.environment.servingMode).toBe('unknown');
      const older = structuredClone(store.saved!);
      older.schemaVersion = schemaVersion;
      delete older.environment.servingMode;
      older.buildId = 'earlier-source-build';
      const originalEnvironment = structuredClone(older.environment);
      controller.dispose();
      store.saved = older;
      await controller.restore();
      expect(controller.report()?.status).toBe('interrupted');
      expect(controller.report()?.buildId).toBe('earlier-source-build');
      expect(controller.report()?.environment).toEqual(originalEnvironment);
      expect(store.saved?.environment).toEqual(originalEnvironment);
    },
  );
  it('applies a Resume requested while a phase change is still stopping engines', async () => {
    await controller.start({ ...config('dynamic'), durationMs: 180000 }, capabilities());
    for (let i = 0; i < 61; i++) advance(1000);
    controller.pause('Paused by user.');
    await controller.resume();
    await flush();
    expect(controller.session?.status).toBe('running');
    const gaps = controller.session!.gaps;
    expect(gaps[gaps.length - 1].endedAt).not.toBeNull();
  });
  it('snapshots checkpoints without sharing the live array', async () => {
    await controller.start({ ...config(), durationMs: 120000 }, capabilities());
    for (let i = 0; i < 25; i++) advance(1000);
    await controller.checkpoint();
    const saved = store.saved!.checkpoints!,
      live = controller.session!.checkpoints!;
    expect(saved.length).toBe(live.length);
    const last = live[live.length - 1];
    expect(saved[saved.length - 1]).toEqual(last);
    live.push({ ...last, t: last.t + 1 });
    expect(store.saved!.checkpoints!.length).toBe(saved.length);
  });
  it('does not count paused intervals towards completion', async () => {
    await controller.start({ ...config(), durationMs: 2000 }, capabilities());
    advance(1000);
    controller.pause('Hidden');
    advance(10000);
    expect(controller.session?.observedActiveMs).toBe(1000);
    expect(controller.session?.status).toBe('paused');
    await controller.resume();
    advance(1000);
    await flush();
    expect(controller.session?.status).toBe('completed');
    expect(controller.session?.observedActiveMs).toBe(2000);
    expect(controller.session?.gaps[0].endedAt).not.toBeNull();
    expect(controller.session?.wallDurationMs).toBe(12000);
  });
  it('does not count a suspension gap even if a worker reports immediately on return', async () => {
    await controller.start(config(), capabilities());
    advance(1000);
    advance(10000);
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.observedActiveMs).toBe(1000);
    expect(controller.session?.gaps[0].reason).toContain('Execution gap');
  });
  it('pauses when work stops progressing while the main thread continues', async () => {
    await controller.start(config(), capabilities());
    for (let i = 0; i < 6; i++) advance(1000, false);
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.gaps[0].reason).toContain('cpu');
    expect(controller.session?.observedActiveMs).toBe(0);
  });
  it('keeps asynchronous four-stream playback running but pauses at the frozen stream timestamp', async () => {
    const run = config('media');
    run.settings.streams = 4;
    await controller.start(run, capabilities());
    const progress = new MediaProgress();
    let samples: MediaSample[] = Array.from({ length: 4 }, () => ({
      currentTime: 0,
      paused: false,
      seeking: false,
      readyState: 4,
    }));
    progress.reset(samples, now);
    const media = engines.find(engine => engine.id === 'media')!;
    for (let second = 1; second <= 12; second++) {
      now += 1000;
      wall += 1000;
      samples = samples.map((s, i) => (i === (second - 1) % 4 ? { ...s, currentTime: s.currentTime + 1 } : s));
      media.listener({
        sessionId: media.sessionId,
        engine: 'media',
        kind: 'activity',
        ...progress.sample(samples, now),
      });
      controller.tick();
      expect(controller.session?.status).toBe('running');
    }
    // Stream 3 last advanced at 11 s; delivered polls must not refresh that timestamp.
    for (let second = 13; second <= 17; second++) {
      now += 1000;
      wall += 1000;
      samples = samples.map((s, i) => (i === 2 ? s : { ...s, currentTime: s.currentTime + 1 }));
      media.listener({
        sessionId: media.sessionId,
        engine: 'media',
        kind: 'activity',
        ...progress.sample(samples, now),
      });
      controller.tick();
    }
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.observedActiveMs).toBe(11000);
    expect(controller.session?.gaps[0].startedAt).toBe(new Date(Date.UTC(2026, 9, 8) + 11000).toISOString());
    expect(controller.session?.anomalies?.[0].detail).toContain('Stream 3:');
    expect(controller.session?.engines.media.counters.stream3Time).toBe(3);
  });
  it('identifies a stale stream when the five-second watchdog expires between media polls', async () => {
    const run = config('media');
    run.settings.streams = 4;
    await controller.start(run, capabilities());
    const media = engines.find(engine => engine.id === 'media')!;
    for (let i = 0; i < 19; i++) advance(250, false);
    now += 150;
    wall += 150;
    media.listener({
      sessionId: media.sessionId,
      engine: 'media',
      kind: 'activity',
      progressAgeMs: 4900,
      counters: { stream3ProgressAgeMs: 4900, stream3Time: 0, stream3Paused: 0, stream3ReadyState: 4 },
    });
    controller.tick();
    advance(250, false);
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.anomalies?.[0].detail).toContain('Stream 3:');
    expect(controller.session?.logs.find(log => log.kind === 'media-stall')?.message).toContain('Stream 3:');
    expect(controller.session?.gaps[0].reason).toContain('Stalled video streams: 3.');
    expect(controller.session?.observedActiveMs).toBe(0);
  });
  it('pauses rather than counting time across a wall-clock jump', async () => {
    await controller.start(config(), capabilities());
    wall -= 3600000;
    now += 1000;
    controller.tick();
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.observedActiveMs).toBe(0);
  });
  it('requires omission acknowledgement and preserves requested versus effective engines', async () => {
    const caps = capabilities();
    caps.gpu = { available: false, reason: 'WebGL2 unavailable' };
    await expect(controller.start(config('combined'), caps)).rejects.toThrow('Acknowledge');
    await controller.start(config('combined'), caps, true);
    expect(controller.session?.config.engines).toContain('gpu');
    expect(controller.session?.effectiveEngines).not.toContain('gpu');
    expect(controller.session?.omissions.gpu).toBe('WebGL2 unavailable');
    expect(controller.session?.engines.gpu.status).toBe('omitted');
  });
  it('rejects a single-engine profile whose capability is unavailable', async () => {
    const caps = capabilities();
    caps.gpu.available = false;
    await expect(controller.start(config('gpu'), caps, true)).rejects.toThrow('No selected workload');
  });
  it('ignores stale messages from a previous session', async () => {
    await controller.start(config(), capabilities());
    const oldId = controller.session!.id;
    await controller.stop();
    wall++;
    await controller.start(config(), capabilities());
    engines[0].activity(123, oldId);
    expect(controller.session?.engines.cpu.counters).toEqual({});
  });
  it('stops other engines when startup fails', async () => {
    engines[1].fail = true;
    await controller.start(config('combined'), capabilities());
    expect(controller.session?.status).toBe('failed');
    expect(engines.every(engine => engine.stopped)).toBe(true);
    expect(controller.session?.engines.gpu.error).toContain('Injected failure');
  });
  it('pauses on runtime errors and clears the current error on explicit resume', async () => {
    await controller.start(config(), capabilities());
    engines[0].listener({
      sessionId: controller.session!.id,
      engine: 'cpu',
      kind: 'error',
      message: 'Injected failure',
    });
    expect(controller.session?.status).toBe('paused');
    expect(engines[0].paused).toBe(true);
    await controller.resume();
    expect(controller.session?.status).toBe('running');
    expect(controller.session?.engines.cpu.error).toBeUndefined();
    expect(controller.session?.logs.some(log => log.message.includes('Injected failure'))).toBe(true);
  });
  it('keeps cumulative counters across explicit restarts', async () => {
    await controller.start(config(), capabilities());
    engines[0].activity(100);
    controller.pause();
    await controller.resume();
    engines[0].activity(20);
    expect(controller.session?.engines.cpu.counters.operations).toBe(120);
  });
  it('fails initial Start on a cross-engine error while another start is deferred', async () => {
    const gpu = engines.find(engine => engine.id === 'gpu')!;
    const media = engines.find(engine => engine.id === 'media')!;
    let settle!: () => void;
    vi.spyOn(media, 'start').mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          settle = () => {
            media.stopped = false;
            resolve();
          };
        }),
    );
    const starting = controller.start(config('combined'), capabilities());
    gpu.listener({ sessionId: gpu.sessionId, engine: 'gpu', kind: 'error', message: 'GPU context lost during Start' });
    expect(controller.session?.status).toBe('initialising');
    expect(engines.every(engine => engine.stopped)).toBe(true);
    advance(1000, false);
    settle();
    await starting;
    expect(controller.session?.status).toBe('failed');
    expect(controller.session?.endedAt).not.toBeNull();
    expect(controller.session?.observedActiveMs).toBe(0);
    expect(controller.session?.engines.gpu.status).toBe('error');
    expect(controller.session?.engines.gpu.error).toContain('during Start');
    expect(
      controller.session?.logs.some(log => log.kind === 'initialisation-error' && log.message.includes('during Start')),
    ).toBe(true);
    expect(engines.every(engine => engine.stopped)).toBe(true);
    expect(controller.busy).toBe(false);
    expect(store.saved?.status).toBe('failed');
    // Initialisation failure is terminal; Resume cannot silently restart it.
    await controller.resume();
    expect(controller.session?.status).toBe('failed');
  });
  it('retains a cross-engine error during deferred Resume and disposes late successful starts', async () => {
    await controller.start(config('combined'), capabilities());
    engines[0].activity(100);
    controller.pause();
    const gpu = engines.find(engine => engine.id === 'gpu')!;
    const media = engines.find(engine => engine.id === 'media')!;
    let settle!: () => void;
    vi.spyOn(media, 'start').mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          settle = () => {
            media.stopped = false;
            resolve();
          };
        }),
    );
    const resuming = controller.resume();
    gpu.listener({ sessionId: gpu.sessionId, engine: 'gpu', kind: 'error', message: 'GPU context lost during Resume' });
    expect(engines.every(engine => engine.stopped)).toBe(true);
    expect(controller.session?.status).toBe('paused');
    settle();
    await resuming;
    expect(engines.every(engine => engine.stopped)).toBe(true);
    expect(controller.session?.engines.gpu.status).toBe('error');
    expect(controller.session?.engines.gpu.error).toContain('during Resume');
    expect(controller.session?.anomalies?.find(a => a.type === 'context_lost')?.clearedAt).toBeUndefined();
    expect(controller.session?.gaps[0].endedAt).toBeNull();
    expect(controller.busy).toBe(false);
    expect(store.saved?.status).toBe('paused');
    expect(store.saved?.engines.gpu.error).toContain('during Resume');
    await controller.resume();
    engines[0].activity(20);
    expect(controller.session?.status).toBe('running');
    expect(controller.session?.engines.cpu.counters.operations).toBe(120);
    expect(controller.session?.engines.gpu.error).toBeUndefined();
    expect(controller.session?.anomalies?.find(a => a.type === 'context_lost')?.clearedAt).toBeDefined();
  });
  it('retains an error delivered after startup settlement but before Resume promotion', async () => {
    await controller.start(config('combined'), capabilities());
    controller.pause();
    const gpu = engines.find(engine => engine.id === 'gpu')!;
    // Fault injection at the promise-only promotion boundary. Browser event tasks
    // normally cannot interleave here; an error must still not be overwritten.
    const startup = controller as unknown as { startEngines(): Promise<void> };
    const startEngines = startup.startEngines.bind(controller);
    vi.spyOn(startup, 'startEngines').mockImplementationOnce(async () => {
      await startEngines();
      gpu.listener({
        sessionId: gpu.sessionId,
        engine: 'gpu',
        kind: 'error',
        message: 'GPU context lost before promotion',
      });
    });
    await controller.resume();
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.engines.gpu.error).toContain('before promotion');
    expect(controller.session?.gaps[0].endedAt).toBeNull();
    expect(engines.every(engine => engine.stopped)).toBe(true);
  });
  it('disposes partial restarts immediately on a rejected start and again after pending starts settle', async () => {
    await controller.start(config('combined'), capabilities());
    controller.pause();
    const cpu = engines.find(engine => engine.id === 'cpu')!;
    const media = engines.find(engine => engine.id === 'media')!;
    let settle!: () => void;
    vi.spyOn(media, 'start').mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          settle = () => {
            media.stopped = false;
            resolve();
          };
        }),
    );
    cpu.fail = true;
    const resuming = controller.resume();
    await flush();
    expect(engines.every(engine => engine.stopped)).toBe(true);
    settle();
    await resuming;
    expect(engines.every(engine => engine.stopped)).toBe(true);
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.engines.cpu.error).toContain('Injected failure');
  });
  it('Stop releases a deferred Resume immediately and late startup cannot revive it', async () => {
    await controller.start(config('combined'), capabilities());
    controller.pause();
    const media = engines.find(engine => engine.id === 'media')!;
    let settle!: () => void;
    vi.spyOn(media, 'start').mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          settle = () => {
            media.stopped = false;
            resolve();
          };
        }),
    );
    const resuming = controller.resume();
    await controller.stop();
    expect(controller.session?.status).toBe('stopped');
    expect(engines.every(engine => engine.stopped)).toBe(true);
    settle();
    await resuming;
    expect(controller.session?.status).toBe('stopped');
    expect(engines.every(engine => engine.stopped)).toBe(true);
    expect(store.saved?.status).toBe('stopped');
  });
  it.each(['success', 'failure'] as const)(
    'blocks a new Start after Stop until an old Resume settles with %s',
    async outcome => {
      await controller.start(config('combined'), capabilities());
      controller.pause();
      const oldId = controller.session!.id;
      const media = engines.find(engine => engine.id === 'media')!;
      let settle!: () => void;
      vi.spyOn(media, 'start').mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            settle = () => {
              media.stopped = false;
              if (outcome === 'failure') reject(new Error('Late old startup failure'));
              else resolve();
            };
          }),
      );
      const resuming = controller.resume();
      await controller.stop();
      expect(controller.session?.status).toBe('stopped');
      expect(engines.every(engine => engine.stopped)).toBe(true);
      expect(controller.busy).toBe(true);
      await expect(controller.start(config('combined'), capabilities(), false, { id: 'new-session' })).rejects.toThrow(
        'pending startup cleanup',
      );
      expect(controller.session?.id).toBe(oldId);
      settle();
      await resuming;
      expect(engines.every(engine => engine.stopped)).toBe(true);
      expect(controller.busy).toBe(false);
      await controller.start(config('combined'), capabilities(), false, { id: 'new-session' });
      await flush();
      advance(1000);
      expect(controller.session?.id).toBe('new-session');
      expect(controller.session?.status).toBe('running');
      expect(engines.every(engine => !engine.stopped)).toBe(true);
      expect(controller.session?.engines.media.error).toBeUndefined();
    },
  );
  it('does not complete on an unconfirmed final tail and withdraws only credited time on stall', async () => {
    await controller.start(config(), capabilities());
    for (let i = 0; i < 57; i++) advance(1000);
    for (let i = 0; i < 3; i++) advance(1000, false);
    expect(controller.session?.status).toBe('running');
    // Waiting ticks must not move the target or inflate the eventual rollback.
    for (let i = 0; i < 3; i++) advance(1000, false);
    await controller.checkpoint();
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.observedActiveMs).toBe(57000);
    expect(controller.session?.wallDurationMs).toBe(63000);
    expect(controller.session?.gaps[0].startedAt).toBe(new Date(wall - 6000).toISOString());
    expect(store.saved?.status).toBe('paused');
    expect(store.saved?.outcome).not.toBe('completed_clean');
    await controller.resume();
    for (let i = 0; i < 3; i++) advance(1000);
    await controller.stop();
    expect(controller.session?.status).toBe('completed');
    expect(controller.session?.observedActiveMs).toBe(60000);
  });
  it('checkpoints and recovers only confirmed credit while final completion is pending', async () => {
    await controller.start({ ...config(), durationMs: 2000 }, capabilities());
    advance(1000);
    advance(1000, false);
    expect(controller.session?.status).toBe('running');
    expect(controller.session?.observedActiveMs).toBe(1000);
    await controller.checkpoint();
    expect(store.saved?.observedActiveMs).toBe(1000);
    expect(Math.max(...store.saved!.checkpoints!.map(point => point.activeMs))).toBeLessThanOrEqual(1000);
    controller.dispose();
    controller = new Controller(
      engines,
      store,
      { monotonic: () => now, wall: () => wall },
      { appVersion: 'test', buildId: 'test' },
    );
    await controller.restore();
    expect(controller.session?.status).toBe('interrupted');
    expect(controller.session?.observedActiveMs).toBe(1000);
    expect(store.saved?.observedActiveMs).toBe(1000);
  });
  it('rolls back to the oldest engine when multiple engines become stale on the same tick', async () => {
    await controller.start({ ...config('combined'), durationMs: 2000 }, capabilities());
    const media = engines.find(engine => engine.id === 'media')!;
    now += 1000;
    wall += 1000;
    for (const engine of engines.filter(e => e !== media)) engine.activity();
    controller.tick();
    for (let i = 0; i < 4; i++) advance(1000, false);
    advance(2000, false);
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.observedActiveMs).toBe(0);
    expect(controller.session?.gaps[0].reason).toContain('media');
  });
  it('waits for every engine to confirm a fixed final boundary despite staggered polls', async () => {
    await controller.start({ ...config('combined'), durationMs: 2000 }, capabilities());
    advance(1000);
    advance(1000, false);
    const media = engines.find(engine => engine.id === 'media')!;
    now += 250;
    wall += 250;
    for (const engine of engines.filter(e => e !== media)) engine.activity();
    controller.tick();
    expect(controller.session?.status).toBe('running');
    now += 250;
    wall += 250;
    // This media poll confirms progress only through 1.5 s, before the 2 s target.
    media.listener({ sessionId: media.sessionId, engine: 'media', kind: 'activity', progressAgeMs: 1000 });
    controller.tick();
    expect(controller.session?.status).toBe('running');
    now += 250;
    wall += 250;
    media.activity();
    controller.tick();
    await controller.stop();
    expect(controller.session?.status).toBe('completed');
    expect(controller.session?.observedActiveMs).toBe(2000);
    expect(controller.session?.wallDurationMs).toBe(2750);
  });
  it('requires a first progress sample even for a one-second session', async () => {
    await controller.start({ ...config(), durationMs: 1000 }, capabilities());
    advance(1000, false);
    expect(controller.session?.status).toBe('running');
    for (let i = 0; i < 5; i++) advance(1000, false);
    expect(controller.session?.status).toBe('paused');
    expect(controller.session?.observedActiveMs).toBe(0);
  });
  it.each(['pause', 'stop'] as const)(
    'withdraws a pending completion tail on %s without counting confirmation wait',
    async action => {
      await controller.start({ ...config(), durationMs: 2000 }, capabilities());
      advance(1000);
      advance(1000, false);
      advance(1000, false);
      if (action === 'pause') controller.pause();
      else await controller.stop();
      await controller.checkpoint();
      expect(controller.session?.observedActiveMs).toBe(1000);
      expect(controller.session?.status).toBe(action === 'pause' ? 'paused' : 'stopped');
      expect(store.saved?.observedActiveMs).toBe(1000);
      expect(store.saved?.checkpoints?.slice(-1)[0]?.activeMs).toBe(1000);
      if (action === 'pause') {
        await controller.resume();
        advance(1000);
        await controller.stop();
        expect(controller.session?.status).toBe('completed');
      }
    },
  );
  it('bounds final rollback to the resumed active segment even when a sample predates it', async () => {
    await controller.start({ ...config('media'), durationMs: 3000 }, capabilities());
    advance(2000);
    controller.pause();
    advance(10000, false);
    await controller.resume();
    const media = engines.find(engine => engine.id === 'media')!;
    now += 1000;
    wall += 1000;
    media.listener({ sessionId: media.sessionId, engine: 'media', kind: 'activity', progressAgeMs: 3000 });
    controller.tick();
    controller.pause();
    expect(controller.session?.observedActiveMs).toBe(2000);
  });
  it('recovers a running checkpoint as interrupted without restarting engines', async () => {
    await controller.start(config(), capabilities());
    advance(1000);
    await controller.checkpoint();
    controller.dispose();
    controller = new Controller(engines, store, { monotonic: () => now, wall: () => wall });
    await controller.restore();
    expect(controller.session?.status).toBe('interrupted');
    expect(controller.session?.endedAt).toBe(new Date(controller.session!.lastHeartbeatAt!).toISOString());
    expect(controller.session?.observedActiveMs).toBe(1000);
    expect(engines[0].starts).toBe(1);
    expect(controller.session?.logs.slice(-1)[0]?.message).toContain('unknown');
  });
  it('shows checkpoint failure and retains the previously committed timestamp', async () => {
    await controller.start(config(), capabilities());
    const checkpoint = controller.session!.lastCheckpointAt;
    store.failure = true;
    advance(1000);
    await controller.checkpoint();
    expect(controller.session?.capabilities.storage.available).toBe(false);
    expect(controller.session?.lastCheckpointAt).toBe(checkpoint);
    expect(controller.report()?.logs.slice(-1)[0]?.kind).toBe('storage-error');
  });
  it('retries failed writes and raises a critical condition after three failures', async () => {
    await controller.start(config(), capabilities());
    store.failure = true;
    for (let i = 0; i < 3; i++) {
      advance(1000);
      await controller.checkpoint();
    }
    expect(controller.session!.checkpointFailures).toBeGreaterThanOrEqual(3);
    expect(controller.session!.anomalies!.some(a => a.type === 'checkpoint_failure' && a.severity === 'critical')).toBe(
      true,
    );
    store.failure = false;
    advance(1000);
    await controller.checkpoint();
    expect(controller.session!.checkpointFailures).toBe(0);
    expect(controller.session!.anomalies!.find(a => a.type === 'checkpoint_failure')!.clearedAt).toBeDefined();
  });
  it('preserves a legacy unfinished export without fabricating a heartbeat', async () => {
    await controller.start(config(), capabilities());
    await controller.checkpoint();
    store.saved!.schemaVersion = 1;
    delete store.saved!.lastHeartbeatAt;
    controller.dispose();
    controller = new Controller(engines, store, { monotonic: () => now, wall: () => wall });
    await controller.restore();
    expect(controller.session!.status).toBe('interrupted');
    expect(controller.session!.endedAt).toBeNull();
  });
  it('commits terminal state after preceding checkpoints', async () => {
    await controller.start(config(), capabilities());
    controller.pause();
    await controller.stop();
    expect(store.saved?.status).toBe('stopped');
    expect(store.saved?.gaps[0].endedAt).not.toBeNull();
  });
  it('changes dynamic phases without resetting active time or restarting media', async () => {
    await controller.start({ ...config('dynamic'), durationMs: 120000 }, capabilities());
    for (let i = 0; i < 60; i++) advance(1000);
    await flush();
    await flush();
    expect(controller.session?.phase).toBe('GPU emphasis');
    expect(controller.session?.observedActiveMs).toBe(60000);
    expect(engines.find(engine => engine.id === 'media')?.starts).toBe(1);
    expect(engines[0].starts).toBe(2);
  });
  it('bounds log growth without losing an aggregate truncation count', async () => {
    await controller.start(config(), capabilities());
    for (let i = 0; i < 1100; i++)
      engines[0].listener({ sessionId: controller.session!.id, engine: 'cpu', kind: 'error', message: 'failure' });
    expect(controller.session?.logs.length).toBe(1000);
    expect(controller.session!.truncatedLogs).toBeGreaterThan(0);
  });
  it('preserves pre-resume media counters across automatic phase transitions', async () => {
    await controller.start({ ...config('dynamic'), durationMs: 120000 }, capabilities());
    const media = engines.find(engine => engine.id === 'media')!;
    media.activity(100);
    controller.pause();
    await controller.resume();
    for (let i = 0; i < 60; i++) {
      now += 1000;
      wall += 1000;
      for (const engine of engines) engine.activity(20);
      controller.tick();
    }
    await flush();
    await flush();
    media.activity(30);
    expect(controller.session?.phase).toBe('GPU emphasis');
    expect(controller.session?.engines.media.counters.operations).toBe(130);
  });
});
