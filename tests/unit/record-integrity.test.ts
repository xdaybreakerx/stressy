// Long and faulty runs through the controller: the record must neither claim a clean
// result that did not happen nor push out its own evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Controller } from '../../src/controller';
import { gapDuration, isLive, outcome, RATE_KEYS, rateChange } from '../../src/evidence';
import type { SessionStore } from '../../src/persistence';
import { preset, requestedEngines } from '../../src/profiles';
import {
  ENGINE_IDS,
  type Capabilities,
  type Engine,
  type EngineEvent,
  type EngineId,
  type HistoryRecord,
  type RunConfig,
  type Session,
} from '../../src/types';

const HOUR = 3_600_000;
const NOMINAL = { cpu: 350e6, gpu: 180, memory: 1000 * 1048576, media: 1 };
/** Works at a steady rate and restarts its counter on every start, as the real engines do. */
class FakeEngine implements Engine {
  private listener = (_event: EngineEvent) => {};
  private sessionId = '';
  private total = 0;
  live = false;
  starts = 0;
  rate = 1;
  graphics?: string;
  onStart?: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
  constructor(readonly id: EngineId) {}
  async probe() {
    return { available: true, reason: 'test' };
  }
  async start(sessionId: string) {
    this.starts++;
    this.sessionId = sessionId;
    this.total = 0;
    await this.onStart?.();
    this.live = true;
  }
  pause() {
    this.live = false;
  }
  async stop() {
    this.live = false;
    await this.onStop?.();
  }
  dispose() {
    this.live = false;
  }
  onEvent(listener: (event: EngineEvent) => void) {
    this.listener = listener;
  }
  work(ms: number, progressAgeMs?: number) {
    if (!this.live) return;
    this.total += (NOMINAL[this.id] * ms * this.rate) / 1000;
    this.listener({
      sessionId: this.sessionId,
      engine: this.id,
      kind: 'activity',
      counters: { [RATE_KEYS[this.id]]: this.total },
      progressAgeMs,
    });
  }
  error(message: string) {
    this.listener({ sessionId: this.sessionId, engine: this.id, kind: 'error', message });
  }
}
class FakeStore implements SessionStore {
  saved?: Session;
  saves = 0;
  failure = false;
  rows: HistoryRecord[] = [];
  async probe() {}
  async save(session: Session) {
    this.saves++;
    if (this.failure) throw new Error('Quota exceeded');
    this.saved = session;
  }
  async latest() {
    return this.saved && structuredClone(this.saved);
  }
  async amend(change: (record: HistoryRecord) => boolean) {
    for (const row of this.rows) change(row);
  }
}
const capabilities = (storage = true): Capabilities => ({
  ...(Object.fromEntries(
    [...ENGINE_IDS, 'wakeLock', 'offline'].map(id => [id, { available: true, reason: 'test' }]),
  ) as Capabilities),
  storage: { available: storage, reason: 'test' },
});
const config = (profile: RunConfig['profile'], durationMs: number): RunConfig => ({
  profile,
  presetVersion: 2,
  durationMs,
  intensity: 'high',
  seed: 1,
  engines: requestedEngines(profile),
  settings: preset('high', 8),
});
const flush = async (turns = 30) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

describe('record integrity', () => {
  let engines: FakeEngine[], store: FakeStore, controller: Controller, now: number, wall: number;
  const make = () =>
    new Controller(engines, store, { monotonic: () => now, wall: () => wall }, { appVersion: 'test', buildId: 'test' });
  beforeEach(() => {
    // Ticks are driven by hand; the controller's own interval must not add any.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    now = 0;
    wall = Date.UTC(2026, 9, 8);
    engines = ENGINE_IDS.map(id => new FakeEngine(id));
    store = new FakeStore();
    controller = make();
  });
  afterEach(() => {
    controller.dispose();
    vi.useRealTimers();
  });
  const engine = (id: EngineId) => engines.find(e => e.id === id)!;
  const session = () => controller.session!;
  const status = () => session().status as string;
  const pass = (ms: number) => {
    now += ms;
    wall += ms;
  };
  /** One second: engines report, then the controller ticks. */
  async function step(ms = 1000) {
    pass(ms);
    for (const e of engines) e.work(ms);
    controller.tick();
    await flush(12);
  }
  const steps = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) await step();
  };
  const toEnd = async () => {
    while (status() === 'running') await step();
    await flush();
  };
  const anomalies = (type: string) => session().anomalies!.filter(a => a.type === type);
  const logs = (kind: string) => session().logs.filter(l => l.kind === kind);

  describe('graphics name', () => {
    it('records the name from the running context, and a different one after Resume', async () => {
      engine('gpu').graphics = 'Card A';
      const probed = capabilities();
      probed.gpu.graphics = 'Probe card';
      await controller.start(config('gpu', HOUR), probed);
      expect(session().graphics).toEqual(['Card A']);
      for (const name of ['Card A', 'Card B']) {
        controller.pause();
        engine('gpu').graphics = name;
        await controller.resume();
      }
      expect(status()).toBe('running');
      expect(session().graphics).toEqual(['Card A', 'Card B']);
      expect(logs('graphics')).toHaveLength(1);
      expect(store.saved!.graphics).toEqual(['Card A', 'Card B']);
    });
  });

  describe('storage failure', () => {
    it('retries every ten seconds, logs the outage once and keeps earlier evidence', async () => {
      await controller.start(config('combined', 24 * HOUR), capabilities());
      await steps(600);
      const points = session().checkpoints!.length,
        saves = store.saves;
      store.failure = true;
      for (let i = 0; i < 1200; i++) await step(250);
      expect(store.saves - saves).toBeLessThanOrEqual(31);
      expect(session().checkpoints!.length - points).toBe(30);
      expect(logs('storage-error')).toHaveLength(1);
      expect(logs('start')).toHaveLength(1);
      expect(session().truncatedLogs).toBe(0);
      expect(anomalies('checkpoint_failure')).toMatchObject([{ severity: 'critical' }]);
      store.failure = false;
      await steps(11);
      expect(session().checkpointFailures).toBe(0);
      expect(logs('storage-recovered')).toHaveLength(1);
      expect(anomalies('checkpoint_failure')[0].clearedAt).toBeDefined();
      // Everything sampled during the outage reaches storage with the next save.
      expect(store.saved!.checkpoints).toEqual(session().checkpoints!.slice(0, store.saved!.checkpoints!.length));
      expect(store.saved!.checkpoints!.length).toBeGreaterThanOrEqual(points + 30);
    });
    it('becomes critical on the third consecutive failure', async () => {
      await controller.start(config('cpu', HOUR), capabilities());
      store.failure = true;
      await steps(29);
      expect(anomalies('checkpoint_failure')).toHaveLength(0);
      await step();
      expect(anomalies('checkpoint_failure')).toMatchObject([{ severity: 'critical' }]);
    });
    it.each(['failing', 'unavailable'] as const)('detects a rate drop while storage is %s', async mode => {
      await controller.start(config('cpu', 40 * 60_000), capabilities(mode === 'failing'));
      store.failure = true;
      await steps(20 * 60);
      expect(session().evidence!.baselines.Sustained.cpu).toBeCloseTo(NOMINAL.cpu);
      engine('cpu').rate = 0.3;
      await toEnd();
      expect(status()).toBe('completed');
      expect(anomalies('rate_drop')).toMatchObject([{ engine: 'cpu', severity: 'critical' }]);
      expect(session().checkpoints!.length).toBeGreaterThanOrEqual(240);
      expect(outcome(session())).toBe('Completed with anomalies');
    });
  });

  describe('sampling', () => {
    it('takes no extra point or partial rate for marks, notes and other saves', async () => {
      await controller.start(config('cpu', HOUR), capabilities());
      await steps(100);
      await step(250);
      controller.mark('flicker seen');
      await steps(3);
      await controller.checkpoint();
      await steps(7);
      const points = session().checkpoints!;
      expect(points.map(p => p.activeMs)).toEqual([...Array.from({ length: 11 }, (_, i) => i * 10_000), 110_250]);
      for (const point of points.slice(1)) expect(point.rates.cpu! / NOMINAL.cpu).toBeCloseTo(1, 1);
    });
    it('keeps the first and last hour of an uninterrupted 24-hour Endurance run', async () => {
      // Each phase restart takes 250 ms, as a worker acknowledging Stop does.
      const waiting: (() => void)[] = [];
      engine('cpu').onStop = () => {
        if (status() === 'running') return new Promise<void>(resolve => waiting.push(resolve));
      };
      await controller.start(config('endurance', 24 * HOUR), capabilities(false));
      while (status() === 'running') {
        if (waiting.length) {
          pass(250);
          for (const resolve of waiting.splice(0)) resolve();
          await flush(16);
        }
        pass(1000);
        for (const e of engines) e.work(1000);
        controller.tick();
        if (waiting.length) await flush(4);
      }
      const s = session(),
        points = s.checkpoints!;
      expect(status()).toBe('completed');
      expect(engine('cpu').starts).toBe(1440);
      expect(points[0].activeMs).toBe(0);
      expect(points[points.length - 1].activeMs).toBe(24 * HOUR);
      expect(s.evidence!.checkpointCompactions).toBe(0);
      for (const hour of [0, 23]) {
        const rated = points.filter(
          p => p.activeMs > hour * HOUR && p.activeMs <= (hour + 1) * HOUR && p.rates.cpu !== undefined,
        );
        expect(rated).toHaveLength(360);
      }
      expect(rateChange(s, 'cpu')).toMatch(/^-?0\.\d%/);
      expect(s.logs[0].kind).toBe('start');
      expect(s.truncatedLogs).toBe(0);
      expect(outcome(s)).toBe('Completed, no anomalies');
    }, 60_000);
    it('updates only the heartbeat while paused', async () => {
      await controller.start(config('combined', 24 * HOUR), capabilities());
      await steps(3600);
      engine('gpu').error('GPU context lost.');
      await flush();
      const points = session().checkpoints!.length,
        entries = session().logs.length;
      for (let i = 0; i < 1000; i++) {
        pass(10_000);
        controller.tick();
        await flush(6);
      }
      expect(session().checkpoints).toHaveLength(points);
      expect(session().logs).toHaveLength(entries);
      expect(store.saved!.lastHeartbeatAt).toBe(wall);
      // The closing state at the moment of pausing is kept.
      expect(session().checkpoints![points - 1].activeMs).toBe(session().observedActiveMs);
    });
    it('keeps one rate-drop anomaly per phase and earlier critical evidence through a 24-hour run', async () => {
      await controller.start(config('endurance', 24 * HOUR), capabilities(false));
      await steps(600);
      engine('gpu').error('GPU context lost.');
      await controller.resume();
      while (status() === 'running') {
        // After an hour the CPU loses 30%, only while the GPU rests.
        engine('cpu').rate = session().observedActiveMs > HOUR && session().phase === 'CPU emphasis' ? 0.7 : 1;
        pass(1000);
        for (const e of engines) e.work(1000);
        controller.tick();
        if (session().observedActiveMs % 60_000 < 1000) await flush(20);
      }
      expect(anomalies('rate_drop')).toMatchObject([{ engine: 'cpu', phase: 'CPU emphasis', severity: 'warning' }]);
      expect(anomalies('context_lost')).toHaveLength(1);
      expect(logs('rate-drop')).toHaveLength(1);
      expect(logs('start')).toHaveLength(1);
    }, 60_000);
  });

  describe('engine starts', () => {
    it('raises a critical anomaly when an engine cannot start at a phase change', async () => {
      await controller.start(config('dynamic', 180_000), capabilities());
      await steps(59);
      engine('gpu').onStart = () => {
        engine('gpu').onStart = undefined;
        throw new Error('WebGL2 context unavailable.');
      };
      await steps(2);
      expect(status()).toBe('paused');
      expect(anomalies('engine_error')).toMatchObject([{ engine: 'gpu', severity: 'critical' }]);
      await controller.resume();
      await toEnd();
      expect(status()).toBe('completed');
      expect(session().engines.gpu.error).toBeUndefined();
      expect(anomalies('engine_error')[0].clearedAt).toBeDefined();
      expect(outcome(session())).toBe('Completed with anomalies');
    });
    it('raises a critical anomaly for failed Resume attempts', async () => {
      await controller.start(config('combined', 60_000), capabilities());
      await steps(10);
      controller.pause();
      let failures = 3;
      engine('gpu').onStart = () => {
        if (failures-- > 0) throw new Error('GPU framebuffer incomplete.');
      };
      for (let i = 0; i < 4; i++) await controller.resume();
      await toEnd();
      expect(anomalies('engine_error')).toMatchObject([{ engine: 'gpu', severity: 'critical', count: 3 }]);
      expect(outcome(session())).toBe('Completed with anomalies');
    });
    // The real engines reject a pending start when they are stopped or paused.
    function cancellableMedia() {
      const media = engine('media');
      let cancel = (_error: Error) => {};
      media.onStart = () =>
        new Promise<void>((_, reject) => {
          cancel = reject;
        });
      const cancelled = () => cancel(new Error('Media startup was cancelled.'));
      media.onStop = cancelled;
      media.pause = cancelled;
    }
    it.each(['start', 'resume'] as const)('records no engine error when Stop cancels a pending %s', async when => {
      if (when === 'resume') {
        await controller.start(config('combined', HOUR), capabilities());
        controller.pause();
      }
      cancellableMedia();
      const pending =
        when === 'start' ? controller.start(config('combined', HOUR), capabilities()) : controller.resume();
      await flush();
      await controller.stop();
      await pending;
      expect(status()).toBe('stopped');
      expect(session().engines.media).toMatchObject({ status: 'stopped' });
      expect(session().engines.media.error).toBeUndefined();
      expect(session().anomalies).toEqual([]);
      expect(session().logs.filter(l => /error/.test(l.kind))).toEqual([]);
    });
    it('stays paused and can resume when the page is hidden during startup', async () => {
      cancellableMedia();
      const pending = controller.start(config('combined', HOUR), capabilities());
      await flush();
      controller.visibility(false);
      await pending;
      expect(status()).toBe('paused');
      expect(anomalies('engine_error')).toEqual([]);
      controller.visibility(true);
      engine('media').onStart = undefined;
      await controller.resume();
      expect(status()).toBe('running');
      await steps(1);
      expect(session().observedActiveMs).toBe(1000);
    });
    it('stays paused when the page is hidden while Resume is starting engines', async () => {
      await controller.start(config('cpu', HOUR), capabilities());
      controller.pause();
      let release = () => {};
      engine('cpu').onStart = () => new Promise<void>(resolve => (release = resolve));
      const resuming = controller.resume();
      await flush();
      controller.visibility(false);
      release();
      await resuming;
      expect(status()).toBe('paused');
      expect(engine('cpu').live).toBe(false);
      controller.visibility(true);
      engine('cpu').onStart = undefined;
      await controller.resume();
      expect(status()).toBe('running');
    });
    it('commits a first record while engines are still starting, without delaying media', async () => {
      let settle!: () => void;
      engine('gpu').onStart = () => new Promise<void>(resolve => (settle = resolve));
      const pending = controller.start(config('combined', HOUR), capabilities());
      // play() needs the user gesture, so media must start before start() first yields.
      expect(engine('media').starts).toBe(1);
      await flush();
      expect(store.saved).toMatchObject({ status: 'initialising', observedActiveMs: 0, lastHeartbeatAt: wall });
      settle();
      await pending;
      expect(store.saved?.status).toBe('running');
    });
  });

  describe('main-thread delay and stalled engines', () => {
    it('does not blame an engine for a main-thread block shorter than the gap limit', async () => {
      await controller.start(config('combined', HOUR), capabilities());
      await steps(10);
      pass(750);
      controller.tick();
      // The overdue tick runs before the queued worker reports are delivered.
      pass(4500);
      controller.tick();
      expect(session().anomalies).toEqual([]);
      // A clip that ended during the block is still rewinding at the first late poll.
      for (const e of engines) e.work(1000, e.id === 'media' ? 5250 : 0);
      pass(250);
      controller.tick();
      expect(session().anomalies).toEqual([]);
      expect(status()).toBe('running');
      await steps(5);
      expect(session().observedActiveMs).toBe(20_500);
    });
    it('still catches a dead worker in about five seconds while others report', async () => {
      await controller.start(config('cpu', HOUR), capabilities());
      await steps(10);
      let silent = 0;
      while (status() === 'running' && silent < 10_000) {
        silent += 250;
        pass(250);
        // The remaining workers keep reporting, with the dead one's growing age.
        if (silent % 1000 === 0) engine('cpu').work(750, silent);
        controller.tick();
      }
      expect(silent).toBeLessThanOrEqual(5500);
      expect(anomalies('engine_stall')).toMatchObject([{ engine: 'cpu' }]);
      expect(session().observedActiveMs).toBe(10_000);
    });
    it('catches a dead worker even when a main-thread block hides its first seconds', async () => {
      await controller.start(config('cpu', HOUR), capabilities());
      await steps(10);
      let silent = 4500;
      pass(silent);
      controller.tick();
      while (status() === 'running' && silent < 20_000) {
        silent += 250;
        pass(250);
        controller.tick();
      }
      expect(silent).toBeLessThanOrEqual(9000);
      expect(session().observedActiveMs).toBe(10_000);
    });
  });

  describe('sleep and clock changes', () => {
    const sleep = () => {
      // The monotonic clock stops during system sleep.
      wall += 8 * HOUR;
      now += 100;
    };
    it.each(['pause', 'hide', 'stop', 'error'] as const)('records sleep noticed first by %s', async event => {
      await controller.start(config('combined', HOUR), capabilities());
      await steps(60);
      sleep();
      if (event === 'pause') controller.pause();
      else if (event === 'hide') controller.visibility(false);
      else if (event === 'error') engine('gpu').error('GPU context lost.');
      else await controller.stop();
      if (event !== 'stop') {
        controller.visibility(true);
        await controller.resume();
        await controller.stop();
      }
      expect(gapDuration(session())).toBe(8 * HOUR);
      expect(session().gaps[0]).toMatchObject({ cause: 'suspected_sleep' });
      expect(anomalies('gap')).toMatchObject([{ severity: 'critical', gapCause: 'suspected_sleep' }]);
      expect(session().observedActiveMs).toBe(60_000);
    });
    it.each([true, false])('records sleep during a phase restart (tick before it settles: %s)', async ticked => {
      await controller.start(config('dynamic', 180_000), capabilities());
      await steps(59);
      let settle!: () => void;
      engine('gpu').onStart = () => {
        engine('gpu').onStart = undefined;
        return new Promise<void>(resolve => (settle = resolve));
      };
      await step();
      sleep();
      if (ticked) controller.tick();
      settle();
      await flush();
      expect(status()).toBe('paused');
      expect(anomalies('gap')).toHaveLength(1);
      expect(Date.parse(session().gaps[0].startedAt)).toBe(wall - 8 * HOUR);
      expect(engines.some(e => e.live)).toBe(false);
      await controller.resume();
      await toEnd();
      expect(gapDuration(session())).toBe(8 * HOUR);
      expect(outcome(session())).toBe('Completed with anomalies');
    });
    it('keeps wall time and point order when the clock is set back', async () => {
      await controller.start(config('cpu', 2 * HOUR), capabilities());
      await steps(60);
      wall -= 24 * HOUR;
      await step(250);
      expect(status()).toBe('paused');
      await steps(30);
      await controller.resume();
      await toEnd();
      const s = session();
      expect(status()).toBe('completed');
      expect(s.observedActiveMs).toBe(2 * HOUR);
      // One minute, the pause, then the remaining active time.
      expect(s.wallDurationMs).toBe(2 * HOUR + 30_250);
      const times = s.checkpoints!.map(p => p.t);
      expect(times[0]).toBe(Date.parse(s.startedAt));
      expect(times[times.length - 1]).toBe(times[0] + s.wallDurationMs);
      for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]);
    });
    it('never reports less wall time than active time when the clocks drift apart', async () => {
      await controller.start(config('cpu', HOUR), capabilities());
      for (let i = 0; i < 600; i++) {
        await step();
        wall -= 1;
      }
      await controller.stop();
      expect(session().wallDurationMs).toBeGreaterThanOrEqual(session().observedActiveMs);
    });
  });

  describe('unfinished records', () => {
    it('opens a record from a crashed tab as interrupted, never as a live session', async () => {
      await controller.start(config('combined', HOUR), capabilities());
      await steps(60);
      const crashed = structuredClone(store.saved!);
      controller.dispose();
      pass(8 * HOUR);
      controller = make();
      controller.openSession(crashed);
      expect(status()).toBe('interrupted');
      expect(isLive(session())).toBe(false);
      expect(session().endedAt).toBe(new Date(crashed.lastHeartbeatAt!).toISOString());
      controller.pause();
      await controller.resume();
      controller.tick();
      expect(status()).toBe('interrupted');
      expect(session().wallDurationMs).toBeLessThan(HOUR);
      expect(outcome(controller.report()!)).toBe('Interrupted');
    });
    it.each(['restore', 'start'] as const)('converts other unfinished history rows on %s', async when => {
      const row = (id: string, state: Session['status']) => ({
        ...(structuredClone(store.saved!) as unknown as HistoryRecord),
        id,
        status: state,
        outcome: undefined,
      });
      await controller.start(config('cpu', HOUR), capabilities());
      await controller.stop();
      store.rows = [row('orphan', 'running'), row('finished', 'stopped'), row('current', 'running')];
      if (when === 'restore') await controller.restore();
      else await controller.start(config('cpu', HOUR), capabilities(), false, { id: 'current' });
      await flush();
      expect(store.rows.map(r => r.status)).toEqual([
        'interrupted',
        'stopped',
        when === 'start' ? 'running' : 'interrupted',
      ]);
      expect(outcome(store.rows[0])).toBe('Interrupted');
    });
    it('does not attribute a later crash to a pagehide the run survived', async () => {
      await controller.start(config('combined', HOUR), capabilities());
      await steps(10);
      controller.visibility(false, true);
      controller.visibility(true);
      await controller.resume();
      await steps(60);
      controller.dispose();
      controller = make();
      await controller.restore();
      expect(session().endReason).toBe('no_clean_shutdown');
    });
  });
});
