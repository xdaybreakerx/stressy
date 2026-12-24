import {
  ENGINE_IDS,
  type Capabilities,
  type Engine,
  type EngineEvent,
  type EngineId,
  type RunConfig,
  type Session,
} from './types';
import { phaseFor, validateConfig } from './profiles';
import type { SessionStore } from './persistence';
import {
  ANOMALY_CONFIG,
  appendLog,
  CHECKPOINT_INTERVAL_MS,
  classifyGap,
  clearAnomaly,
  EVIDENCE_LIMITS,
  EvidenceSampler,
  interrupt,
  isLive,
  machineOutcome,
  raiseAnomaly,
} from './evidence';
import { fingerprint } from './recipes';
import type { PauseReason, GapCause } from './types';

export { isLive };
const MAX_GAPS = 500;
const MAX_GRAPHICS_NAMES = 4;
// Engines report about once a second, so a tick later than this delayed their reports too.
const LATE_TICK_MS = 1000;
export interface Clock {
  monotonic(): number;
  wall(): number;
  scale?: number;
}
const browserClock: Clock = { monotonic: () => performance.now(), wall: () => Date.now() };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export class Controller {
  session?: Session;
  busy = false;
  private pendingStartups = 0;
  private stopping = false;
  private sampler = new EvidenceSampler();
  visible = true;
  wakeLocked = false;
  private lastTick = 0;
  private activeSince = 0;
  private completionAt?: number;
  private startupFailure?: (error: unknown) => void;
  private engineErrorSerial = 0;
  private lastWall = 0;
  private startedWall = 0;
  private elapsedAt = { now: 0, wall: 0 };
  private lateTicks: { at: number; ms: number }[] = [];
  private lastCheckpoint = 0;
  private lastActivity = new Map<EngineId, number>();
  private lastMediaSampleAt?: number;
  private counterOffsets = new Map<EngineId, Record<string, number>>();
  private checkpointsPending = 0;
  private checkpointQueue: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private transitioning = false;
  private transition?: Promise<void>;
  private initialisation?: Promise<void>;
  private listeners = new Set<() => void>();
  constructor(
    private engines: Engine[],
    private store: SessionStore,
    private clock: Clock = browserClock,
    private identity = { appVersion: __APP_VERSION__, buildId: __BUILD_ID__ },
  ) {
    for (const engine of engines) engine.onEvent(event => this.event(event));
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private notify(): void {
    for (const listener of this.listeners) listener();
  }
  private iso(wall = this.clock.wall()): string {
    return new Date(wall).toISOString();
  }
  private log(kind: string, message: string): void {
    if (this.session) appendLog(this.session, this.clock.wall(), kind, message);
  }
  async restore(): Promise<void> {
    const saved = await this.store.latest();
    if (saved) {
      if (![1, 2].includes(saved.schemaVersion))
        throw new Error('Saved report uses an unsupported schema; it has not been overwritten.');
      const recovered = interrupt(saved, this.clock.wall());
      this.session = saved;
      if (recovered && saved.schemaVersion === 2) await this.persistSnapshot(false);
      this.notify();
    }
    await this.recoverHistory();
  }
  /**
   * Marks other unfinished records as interrupted. Call only while no other tab is
   * running: any such record then belongs to a tab that has ended.
   */
  async recoverHistory(): Promise<void> {
    const current = isLive(this.session) ? this.session!.id : undefined;
    try {
      await this.store.amend(record => record.id !== current && interrupt(record, this.clock.wall()));
    } catch {
      // The rows stay unfinished in storage; the next load or Start tries again.
    }
  }
  async start(
    config: RunConfig,
    capabilities: Capabilities,
    acknowledgeOmissions = false,
    metadata: {
      id?: string;
      jobRef?: string;
      checklistAck?: string[];
      preflight?: Session['preflight'];
      simulation?: boolean;
      servingMode?: Session['environment']['servingMode'];
    } = {},
  ): Promise<void> {
    if (isLive(this.session) || this.busy || this.pendingStartups)
      throw new Error('Stop the current session and wait for pending startup cleanup before starting another.');
    validateConfig(config);
    const effective = config.engines.filter(id => capabilities[id].available);
    const omissions = Object.fromEntries(
      config.engines.filter(id => !capabilities[id].available).map(id => [id, capabilities[id].reason]),
    );
    if (effective.length === 0) throw new Error('No selected workload is available.');
    if (Object.keys(omissions).length && !acknowledgeOmissions)
      throw new Error('Acknowledge the omitted workloads before starting.');
    this.pendingStartups++;
    this.busy = true;
    const wall = this.clock.wall(),
      now = this.clock.monotonic();
    this.startedWall = wall;
    this.elapsedAt = { now, wall };
    this.lastTick = now;
    this.lastWall = wall;
    this.lastCheckpoint = now;
    this.completionAt = undefined;
    this.lastActivity.clear();
    this.lastMediaSampleAt = undefined;
    this.counterOffsets.clear();
    this.sampler.reset();
    this.session = {
      schemaVersion: 2,
      simulation: metadata.simulation || undefined,
      id: metadata.id || `${wall}-${Math.random().toString(36).slice(2, 10)}`,
      ...this.identity,
      config: copy(config),
      effectiveEngines: effective,
      omissions,
      capabilities: copy(capabilities),
      status: 'initialising',
      startedAt: this.iso(wall),
      endedAt: null,
      lastCheckpointAt: null,
      observedActiveMs: 0,
      wallDurationMs: 0,
      phase: phaseFor(config, 0).name,
      engines: Object.fromEntries(
        ENGINE_IDS.map(id => [
          id,
          { status: effective.includes(id) ? 'initialising' : 'omitted', lastActivityAt: null, counters: {} },
        ]),
      ) as Session['engines'],
      gaps: [],
      logs: [],
      truncatedLogs: 0,
      notes: '',
      fingerprint: fingerprint(config, this.identity.appVersion),
      jobRef: metadata.jobRef?.slice(0, 120),
      checklistAck: metadata.checklistAck || [],
      preflight: metadata.preflight || [],
      anomalies: [],
      marks: [],
      checkpoints: [],
      checkpointFailures: 0,
      evidence: {
        samples: [],
        baselines: {},
        warmupSamples: {},
        rates: {},
        verifyFailures: 0,
        checkpointCompactions: 0,
      },
      environment: {
        servingMode: metadata.servingMode || 'unknown',
        userAgent: typeof navigator === 'undefined' ? 'unknown' : navigator.userAgent,
        logicalProcessorHint: typeof navigator === 'undefined' ? 1 : navigator.hardwareConcurrency || 1,
        os: 'unknown',
        architecture: 'unknown',
      },
      interpretation:
        'This report records browser workload execution, not a hardware diagnostic pass or failure. Physical component coverage, utilisation and interruption causes are unknown.',
    };
    this.log(
      'start',
      'Session initialising. Preset settings are relative workload levels, not hardware utilisation targets.',
    );
    const session = this.session;
    this.recordPoint();
    this.notify();
    try {
      // Media starts first, before any await, preserving the original user gesture.
      this.initialisation = this.startEngines();
      // Load is now applied: a crash from here on must leave a record.
      void this.checkpoint();
      void this.recoverHistory();
      await this.initialisation;
      if (session.status === 'initialising') {
        if (effective.some(id => session.engines[id].status === 'error'))
          throw new Error('An engine failed during startup.');
        session.status = 'running';
        for (const id of effective) {
          session.engines[id].status = 'running';
          this.lastActivity.set(id, this.clock.monotonic());
        }
        this.activeSince = this.lastTick = this.clock.monotonic();
        this.lastWall = this.clock.wall();
        this.log('running', 'Selected workloads started.');
      } else {
        for (const engine of this.activeEngines()) engine.pause();
      }
    } catch (error) {
      // Stop or Pause during startup cancels it, which is not a failed initialisation.
      if (session.status === 'initialising') {
        this.observeElapsed();
        session.status = 'failed';
        session.endedAt = this.iso();
        this.log('initialisation-error', String(error));
        await this.stopEngines();
      }
    } finally {
      if (isLive(session)) this.timer = setInterval(() => this.tick(), 250);
      this.settleStartup();
      await this.checkpoint();
      this.notify();
    }
  }
  private settleStartup(): void {
    this.pendingStartups--;
    this.busy = this.stopping || this.pendingStartups > 0;
  }
  private activeEngines(): Engine[] {
    return this.engines.filter(engine => this.session?.effectiveEngines.includes(engine.id));
  }
  private async startEngines(skipMedia = false): Promise<void> {
    const session = this.session!,
      first = session.status === 'initialising';
    const settings = phaseFor(session.config, session.observedActiveMs).config;
    const engines = this.activeEngines()
      .filter(engine => !skipMedia || engine.id !== 'media')
      .sort((a, b) => Number(b.id === 'media') - Number(a.id === 'media'));
    let failure: Error | undefined;
    const fail = (error: unknown) => {
      failure ||= error instanceof Error ? error : new Error(String(error));
      // A failed batch must release successful and still-starting workloads too.
      // Pending starts can settle later, so cleanup is repeated after settlement.
      for (const engine of this.activeEngines()) engine.dispose();
    };
    this.startupFailure = fail;
    try {
      await Promise.allSettled(
        engines.map(async engine => {
          if (failure) return;
          try {
            await engine.start(session.id, settings, session.config.seed);
            this.recordGraphics(session, engine.graphics);
          } catch (error) {
            if (!failure) {
              // Stop, and Pause during the first start, reject pending starts without a fault.
              const cancelled = !isLive(session) || (first && session.status !== 'initialising');
              if (!cancelled) {
                session.engines[engine.id].status = 'error';
                session.engines[engine.id].error = String(error);
                raiseAnomaly(
                  session,
                  'engine_error',
                  'critical',
                  `${engine.id} could not start. ${String(error)}`,
                  this.clock.wall(),
                  engine.id,
                );
              }
              fail(error);
            }
            throw error;
          }
        }),
      );
      if (failure) {
        fail(failure);
        throw failure;
      }
    } finally {
      if (this.startupFailure === fail) this.startupFailure = undefined;
    }
  }
  /** A restored context may run on other graphics, so each new name is kept. */
  private recordGraphics(session: Session, name: string | undefined): void {
    if (name === undefined || session.graphics?.[session.graphics.length - 1] === name) return;
    const names = (session.graphics ||= []);
    if (names.length >= MAX_GRAPHICS_NAMES) return;
    if (names.length) appendLog(session, this.clock.wall(), 'graphics', 'The browser now names different graphics.');
    names.push(name);
  }
  private async stopEngines(): Promise<void> {
    const results = await Promise.allSettled(this.activeEngines().map(engine => engine.stop()));
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.activeEngines()[index].dispose();
        this.log('cleanup-error', String(result.reason));
      }
    });
    if (this.session)
      for (const id of this.session.effectiveEngines)
        if (this.session.engines[id].status !== 'error') this.session.engines[id].status = 'stopped';
  }
  private event(event: EngineEvent): void {
    const session = this.session;
    if (
      !session ||
      event.sessionId !== session.id ||
      !isLive(session) ||
      !session.effectiveEngines.includes(event.engine)
    )
      return;
    const record = session.engines[event.engine];
    if (event.kind === 'error') {
      this.engineErrorSerial++;
      record.status = 'error';
      record.error = event.message || 'Workload error.';
      this.log('workload-error', `${event.engine}: ${record.error}`);
      const type = /verification|mismatch|fence failed/i.test(record.error)
        ? 'verification_failure'
        : /context lost/i.test(record.error)
          ? 'context_lost'
          : /worker/i.test(record.error)
            ? 'worker_error'
            : 'engine_error';
      if (type === 'verification_failure' && session.evidence) session.evidence.verifyFailures++;
      raiseAnomaly(session, type, 'critical', record.error, this.clock.wall(), event.engine);
      this.startupFailure?.(new Error(record.error));
      if (session.status === 'running')
        this.pause(`Workload error: ${event.engine}. ${record.error}`, undefined, 'unknown_auto');
    } else if (session.status === 'running') {
      const progressAgeMs = event.progressAgeMs ?? 0;
      if (!Number.isFinite(progressAgeMs) || progressAgeMs < 0) return;
      record.lastActivityAt = this.iso(this.clock.wall() - progressAgeMs);
      const offsets = this.counterOffsets.get(event.engine) || {};
      const cumulative = new Set([
        'operations',
        'busyMs',
        'bytesWritten',
        'bytesVerified',
        'passes',
        'frames',
        'draws',
        'confirmedFences',
        'playbackAdvances',
        'decodedFrames',
      ]);
      for (const [key, value] of Object.entries(event.counters || {}))
        record.counters[key] = value + (cumulative.has(key) ? offsets[key] || 0 : 0);
      if (event.engine === 'media') this.lastMediaSampleAt = this.clock.monotonic();
      this.lastActivity.set(event.engine, this.clock.monotonic() - progressAgeMs);
    }
    this.notify();
  }
  /**
   * Updates elapsed time since Start, including pauses and sleep. When the clock is set
   * back, it continues from the monotonic clock instead of freezing until the clock
   * catches up. Returns now on that scale: it never runs backwards, so points, which
   * are stored in time order, are placed by it.
   */
  private observeElapsed(): number {
    const session = this.session!,
      now = this.clock.monotonic(),
      wall = this.clock.wall();
    if (wall < this.elapsedAt.wall) this.startedWall += wall - this.elapsedAt.wall - (now - this.elapsedAt.now);
    this.elapsedAt = { now, wall };
    // The two clocks can drift apart over a day, so active time is also a lower bound.
    session.wallDurationMs = Math.max(session.wallDurationMs, wall - this.startedWall, session.observedActiveMs);
    return Date.parse(session.startedAt) + session.wallDurationMs;
  }
  private recordPoint(): void {
    this.sampler.checkpoint(this.session!, this.observeElapsed(), this.visible, this.wakeLocked);
  }
  /**
   * Pauses the run if sleep, a main-thread stall or a clock change separates now from
   * the last tick. Transitions check too, since they can run before the next tick does.
   */
  private checkGap(): boolean {
    const session = this.session;
    if (session?.status !== 'running') return false;
    const wall = this.clock.wall(),
      delta = this.clock.monotonic() - this.lastTick,
      wallDelta = wall - this.lastWall,
      limit = ANOMALY_CONFIG.gapMs * (this.clock.scale || 1);
    if (delta >= 0 && delta <= limit && Math.abs(wallDelta - delta) <= limit) return false;
    const cause = classifyGap(delta, wallDelta, !this.visible);
    raiseAnomaly(
      session,
      'gap',
      Math.max(delta, wallDelta) > ANOMALY_CONFIG.criticalGapMs ? 'critical' : 'warning',
      `Execution gap or system clock change; ${cause.replace(/_/g, ' ')} is suspected. Coverage is uncertain.`,
      wall,
      undefined,
      cause,
    );
    this.suspend(
      'Execution gap or system clock change; coverage is uncertain.',
      this.lastWall,
      cause === 'suspected_sleep' ? 'suspected_sleep' : 'unknown_auto',
      cause,
    );
    return true;
  }
  /** Time since an engine's last confirmed progress, less any time the main thread could not hear from it. */
  private silence(id: EngineId, now: number): number {
    const last = this.lastActivity.get(id) ?? now;
    let ms = now - last;
    for (const late of this.lateTicks) if (late.at > last) ms -= late.ms;
    return ms;
  }
  tick(): void {
    const session = this.session;
    if (!session || !isLive(session)) return;
    const now = this.clock.monotonic(),
      wall = this.clock.wall(),
      scale = this.clock.scale || 1;
    const delta = now - this.lastTick;
    if (session.status === 'running' && !this.checkGap() && !this.transitioning) {
      if (delta > LATE_TICK_MS * scale) {
        const oldest = Math.min(...this.lastActivity.values());
        this.lateTicks = this.lateTicks.filter(late => late.at > oldest);
        this.lateTicks.push({ at: now, ms: delta - LATE_TICK_MS * scale });
      }
      const stale = session.effectiveEngines
        .filter(id => this.silence(id, now) > ANOMALY_CONFIG.stallMs * scale)
        .sort((a, b) => this.lastActivity.get(a)! - this.lastActivity.get(b)!)[0];
      if (stale) {
        const cutoff = this.lastActivity.get(stale) ?? this.lastTick;
        // Withdraw the unconfirmed tail since the last progressing heartbeat.
        this.withdrawUnconfirmedTail(cutoff);
        // Diagnostic ages are from the last one-second sample; the watchdog may
        // expire between polls. Advance those ages to this tick before filtering.
        const sampleAgeMs = this.lastMediaSampleAt === undefined ? 0 : now - this.lastMediaSampleAt;
        const stalledStreams =
          stale === 'media' && this.lastMediaSampleAt !== undefined
            ? Array.from({ length: session.config.settings.streams }, (_, i) => i + 1).filter(
                i => session.engines.media.counters[`stream${i}ProgressAgeMs`] + sampleAgeMs >= ANOMALY_CONFIG.stallMs,
              )
            : [];
        const details = stalledStreams
          .map(i => {
            const c = session.engines.media.counters,
              p = `stream${i}`;
            const repeat =
              c[`${p}Loops`] === undefined
                ? ''
                : `, duration ${c[`${p}Duration`]?.toFixed(2) ?? 'unknown'}s, ended ${!!c[`${p}Ended`]}, networkState ${c[`${p}NetworkState`]}, repeats ${c[`${p}Loops`]}`;
            return `Stream ${i}: time ${c[`${p}Time`]?.toFixed(2)}s, frames ${c[`${p}Frames`] ?? 'unavailable'}, paused ${!!c[`${p}Paused`]}, seeking ${!!c[`${p}Seeking`]}, readyState ${c[`${p}ReadyState`]}${repeat}.`;
          })
          .join(' ');
        const reason = `No progressing activity from ${stale} for five seconds.${stalledStreams.length ? ` Stalled video streams: ${stalledStreams.join(', ')}.` : ''}`;
        raiseAnomaly(session, 'engine_stall', 'warning', `${reason} ${details} Explicit Resume required.`, wall, stale);
        if (details) this.log('media-stall', details);
        this.suspend(reason, wall - (now - cutoff), 'unknown_auto');
      } else {
        const nextActiveMs = session.observedActiveMs + delta;
        if (this.completionAt === undefined && nextActiveMs >= session.config.durationMs) {
          this.completionAt = this.lastTick + session.config.durationMs - session.observedActiveMs;
        }
        if (this.completionAt !== undefined) {
          // Keep the boundary fixed while asynchronous engine heartbeats arrive.
          // Provisional final credit must not enter checkpoints or recovery.
          if (this.confirmCompletion()) void this.finish('completed');
        } else {
          session.observedActiveMs = nextActiveMs;
          const next = phaseFor(session.config, session.observedActiveMs);
          if (next.name !== session.phase) this.transition = this.transitionPhase(next.name);
        }
      }
    }
    this.observeElapsed();
    this.lastTick = now;
    this.lastWall = wall;
    this.sampler.sample(session, now);
    // Evidence is sampled whether or not it can be saved.
    if (session.status === 'running' && this.sampler.due(session)) this.recordPoint();
    if (this.checkpointsPending === 0 && now - this.lastCheckpoint >= CHECKPOINT_INTERVAL_MS) {
      this.lastCheckpoint = now;
      void this.checkpoint();
    }
    this.notify();
  }
  private async transitionPhase(name: string): Promise<void> {
    if (!this.session || this.transitioning) return;
    this.transitioning = true;
    this.pendingStartups++;
    const session = this.session;
    for (const id of session.effectiveEngines)
      if (id !== 'media') this.counterOffsets.set(id, { ...session.engines[id].counters });
    try {
      await Promise.all(
        this.activeEngines()
          .filter(engine => engine.id !== 'media')
          .map(engine => engine.stop()),
      );
      if (session.status !== 'running') return;
      session.phase = name;
      await this.startEngines(true);
      // Media continues across phases. Preserve any pre-resume counter offset.
      // Sleep during the restart would be lost when the tick baseline moves below.
      if (this.checkGap() || session.status !== 'running') {
        for (const engine of this.activeEngines()) engine.pause();
        return;
      }
      for (const id of session.effectiveEngines) {
        session.engines[id].status = 'running';
        this.lastActivity.set(id, this.clock.monotonic());
      }
      this.sampler.restart(session, this.observeElapsed());
    } catch (error) {
      this.pause(`Phase could not start: ${String(error)}`);
    } finally {
      this.transitioning = false;
      this.activeSince = this.lastTick = this.clock.monotonic();
      this.lastWall = this.clock.wall();
      this.settleStartup();
      await this.checkpoint();
      this.notify();
    }
  }
  private confirmCompletion(): boolean {
    const session = this.session;
    if (!session || this.completionAt === undefined) return false;
    const confirmedAt = Math.max(
      this.activeSince,
      Math.min(...session.effectiveEngines.map(id => this.lastActivity.get(id) ?? this.activeSince)),
    );
    session.observedActiveMs = Math.max(0, session.config.durationMs - Math.max(0, this.completionAt - confirmedAt));
    return session.observedActiveMs >= session.config.durationMs;
  }
  private withdrawUnconfirmedTail(cutoff?: number): void {
    if (!this.session) return;
    if (this.completionAt !== undefined) {
      // Pending final credit is already limited to confirmed progress. Refresh it
      // before leaving Running, then forget the target so Resume earns the rest.
      this.confirmCompletion();
      this.completionAt = undefined;
    } else if (cutoff !== undefined) {
      const from = Math.max(this.activeSince, cutoff);
      this.session.observedActiveMs = Math.max(0, this.session.observedActiveMs - Math.max(0, this.lastTick - from));
    }
  }
  pause(
    reason = 'Paused by user.',
    gapStart?: number,
    code: PauseReason = reason === 'Paused by user.' ? 'user' : 'unknown_auto',
    cause: GapCause = 'unclassified',
  ): void {
    if (!this.checkGap()) this.suspend(reason, gapStart, code, cause);
  }
  private suspend(reason: string, gapStart?: number, code?: PauseReason, cause: GapCause = 'unclassified'): void {
    const session = this.session;
    if (!session || !['initialising', 'running'].includes(session.status)) return;
    this.withdrawUnconfirmedTail();
    this.recordPoint();
    session.status = 'paused';
    session.pauseReason = code;
    this.sampler.reset();
    for (const engine of this.activeEngines()) engine.pause();
    for (const id of session.effectiveEngines)
      if (session.engines[id].status !== 'error') session.engines[id].status = 'paused';
    if (session.gaps.length < MAX_GAPS)
      session.gaps.push({ startedAt: this.iso(gapStart), endedAt: null, reason, pauseReason: code, cause });
    else this.log('gap-limit', 'Gap detail limit reached; additional pauses are represented in the event log.');
    this.log('pause', reason);
    void this.checkpoint();
    this.notify();
  }
  async resume(): Promise<void> {
    const session = this.session;
    if (!session || session.status !== 'paused' || this.busy) return;
    // A pause can land mid phase change; finish it rather than dropping the Resume.
    if (this.transitioning) {
      await this.transition;
      return this.resume();
    }
    this.pendingStartups++;
    this.busy = true;
    this.lastMediaSampleAt = undefined;
    this.notify();
    const errorSerial = this.engineErrorSerial;
    try {
      // Restart engines so failed workers and lost GPU resources are rebuilt. Media
      // play() is invoked before the first await of this explicit Resume gesture.
      for (const id of session.effectiveEngines) this.counterOffsets.set(id, { ...session.engines[id].counters });
      for (const engine of this.activeEngines()) engine.dispose();
      await this.startEngines();
      if (session.status !== 'paused') {
        await this.stopEngines();
        return;
      }
      if (this.engineErrorSerial !== errorSerial) throw new Error('An engine failed while resuming.');
      if (!this.visible) throw new Error('Page hidden while resuming. Keep the page visible and resume again.');
      const gap = session.gaps[session.gaps.length - 1];
      if (gap && !gap.endedAt) gap.endedAt = this.iso();
      for (const id of session.effectiveEngines) {
        session.engines[id].status = 'running';
        delete session.engines[id].error;
        this.lastActivity.set(id, this.clock.monotonic());
      }
      session.status = 'running';
      delete session.pauseReason;
      // The page survived that pagehide, so it cannot explain a later interruption.
      delete session.lastPageHideAt;
      this.sampler.restart(session, this.observeElapsed());
      for (const id of session.effectiveEngines)
        for (const type of ['engine_stall', 'worker_error', 'engine_error', 'context_lost'])
          if (clearAnomaly(session, type, this.clock.wall(), id))
            this.log('anomaly-cleared', `${id}: ${type} cleared on explicit Resume.`);
      this.activeSince = this.lastTick = this.clock.monotonic();
      this.lastWall = this.clock.wall();
      this.log('resume', 'Explicitly resumed; paused intervals are excluded from active duration.');
    } catch (error) {
      for (const engine of this.activeEngines()) engine.dispose();
      if (isLive(session)) this.log('resume-error', String(error));
    } finally {
      this.settleStartup();
      await this.checkpoint();
      this.notify();
    }
  }
  async stop(): Promise<void> {
    await this.finish('stopped');
  }
  private async finish(status: 'stopped' | 'completed'): Promise<void> {
    const session = this.session;
    if (!session || !isLive(session)) return;
    if (status === 'stopped') {
      this.checkGap();
      this.withdrawUnconfirmedTail();
    }
    this.observeElapsed();
    if (session.status === 'running') this.recordPoint();
    session.status = status;
    session.endReason = status === 'completed' ? 'completed' : 'user_stop';
    this.stopping = this.busy = true;
    clearInterval(this.timer);
    this.timer = undefined;
    session.endedAt = this.iso();
    const gap = session.gaps[session.gaps.length - 1];
    if (gap && !gap.endedAt) gap.endedAt = session.endedAt;
    this.log(
      status,
      status === 'completed'
        ? 'Requested active duration reached. This is not a hardware diagnostic pass.'
        : 'Stopped by user.',
    );
    this.notify();
    await this.stopEngines();
    await this.initialisation?.catch(() => {});
    await this.checkpoint();
    this.stopping = false;
    this.busy = this.pendingStartups > 0;
    this.notify();
  }
  async checkpoint(): Promise<void> {
    await this.persistSnapshot(isLive(this.session) || this.busy);
  }
  private async persistSnapshot(heartbeat: boolean): Promise<void> {
    const current = this.session;
    if (!current || (!current.capabilities.storage.available && !current.checkpointFailures)) return;
    // Recorded checkpoints are never edited in place, so share them instead of
    // re-serialising up to 9,000 points on every write; copy only the array.
    const { checkpoints, ...rest } = current;
    const snapshot = copy(rest) as Session;
    if (checkpoints) snapshot.checkpoints = checkpoints.slice();
    if (snapshot.schemaVersion === 2) snapshot.outcome ??= machineOutcome(snapshot);
    snapshot.lastCheckpointAt = this.iso();
    // These fields describe the atomic write only if it commits successfully.
    snapshot.checkpointFailures = 0;
    snapshot.capabilities.storage = {
      available: true,
      reason: 'Checkpoint committed locally; browser storage may still be evicted.',
    };
    clearAnomaly(snapshot, 'checkpoint_failure', this.clock.wall());
    if (heartbeat && snapshot.schemaVersion === 2) snapshot.lastHeartbeatAt = this.clock.wall();
    this.checkpointsPending++;
    this.checkpointQueue = this.checkpointQueue.then(async () => {
      try {
        await this.store.save(snapshot);
        if (this.session?.id === snapshot.id) {
          this.session.lastCheckpointAt = snapshot.lastCheckpointAt;
          if (heartbeat) this.session.lastHeartbeatAt = snapshot.lastHeartbeatAt;
          if (this.session.checkpointFailures) this.log('storage-recovered', 'Checkpoint writes recovered.');
          this.session.checkpointFailures = 0;
          this.session.capabilities.storage = {
            available: true,
            reason: 'Checkpoint committed locally; browser storage may still be evicted.',
          };
          clearAnomaly(this.session, 'checkpoint_failure', this.clock.wall());
        }
      } catch (error) {
        if (this.session?.id === snapshot.id) {
          const session = this.session;
          session.checkpointFailures = (session.checkpointFailures || 0) + 1;
          session.capabilities.storage = {
            available: false,
            reason: `Checkpoint failed: ${String(error)}. Export before leaving.`,
          };
          if (session.checkpointFailures >= ANOMALY_CONFIG.checkpointFailures)
            raiseAnomaly(
              session,
              'checkpoint_failure',
              'critical',
              'Checkpoints are not being saved. Export the in-memory record before leaving.',
              this.clock.wall(),
            );
          // One entry per outage: repeats would push earlier evidence out of the log.
          if (session.checkpointFailures === 1) this.log('storage-error', session.capabilities.storage.reason);
        }
      }
      this.checkpointsPending--;
      this.notify();
    });
    await this.checkpointQueue;
  }
  clearSession(): void {
    if (isLive(this.session) || this.busy) throw new Error('Stop the session first.');
    this.session = undefined;
    this.sampler.reset();
    this.notify();
  }
  openSession(session: Session): void {
    if (isLive(this.session) || this.busy) throw new Error('Stop the session before opening a record.');
    // An unfinished record belongs to an execution that has ended elsewhere.
    interrupt(session, this.clock.wall());
    this.session = session;
    this.sampler.reset();
    this.notify();
  }
  setObservation(tag: NonNullable<Session['observation']>['tag']): void {
    if (this.session) this.session.observation = { tag, setAt: this.clock.wall() };
  }
  mark(note = ''): void {
    if (isLive(this.session) && this.session!.marks!.length < EVIDENCE_LIMITS.marks) {
      this.session!.marks!.push({
        id: `mark-${this.clock.wall()}`,
        t: this.clock.wall(),
        activeMs: this.session!.observedActiveMs,
        note: note.slice(0, 500),
      });
      this.log('mark', note || 'Technician marked this moment.');
      void this.checkpoint();
      this.notify();
    }
  }
  visibility(visible: boolean, pagehide = false): void {
    this.checkGap();
    this.visible = visible;
    if (!this.session || !isLive(this.session)) return;
    this.session.lastVisibilityChangeAt = this.clock.wall();
    if (pagehide) this.session.lastPageHideAt = this.clock.wall();
    this.log('visibility', visible ? 'Page visible.' : 'Page hidden.');
    if (!visible) {
      raiseAnomaly(
        this.session,
        'page_hidden',
        'warning',
        'Page hidden; uncertain time is excluded and explicit Resume is required.',
        this.clock.wall(),
      );
      this.pause('Page hidden. Explicit resume is required.', undefined, 'page_hidden', 'page_hidden');
    }
    void this.checkpoint();
  }
  wakeLock(acquired: boolean, lost = false): void {
    this.wakeLocked = acquired;
    if (lost && this.session?.status === 'running') {
      raiseAnomaly(
        this.session,
        'wake_lock_lost',
        'warning',
        'Screen wake lock was released while running. Check sleep settings before Resume.',
        this.clock.wall(),
      );
      this.pause('Screen wake lock lost. Check sleep settings before Resume.', undefined, 'wake_lock_lost');
    }
  }
  setNotes(notes: string): void {
    if (this.session) this.session.notes = notes.slice(0, 4000);
  }
  recordEvent(kind: string, message: string): void {
    if (isLive(this.session)) {
      this.log(kind, message);
      this.notify();
    }
  }
  report(): Session | undefined {
    const report = this.session && copy(this.session);
    if (report?.schemaVersion === 2) report.outcome ??= machineOutcome(report);
    return report;
  }
  dispose(): void {
    clearInterval(this.timer);
    for (const engine of this.engines) engine.dispose();
    this.listeners.clear();
  }
}
