import {
  type Anomaly,
  type Checkpoint,
  type EngineId,
  type GapCause,
  type HistoryRecord,
  type Session,
  type Severity,
} from './types';

export const CHECKPOINT_INTERVAL_MS = 10_000;
export const ANOMALY_CONFIG = {
  warmupMs: 300_000,
  baselineMs: 600_000,
  rollingMs: 300_000,
  warningDrop: 0.2,
  // Lower than the warning level, so a rate hovering there is one episode, not hundreds.
  clearedDrop: 0.15,
  criticalDrop: 0.4,
  debounceMs: 60_000,
  stallMs: 5000,
  gapMs: 5000,
  criticalGapMs: 300_000,
  checkpointFailures: 3,
};
export const EVIDENCE_LIMITS = { checkpoints: 9000, series: 1440, anomalies: 500, marks: 100, logs: 1000 };
export const RATE_KEYS: Record<EngineId, string> = {
  cpu: 'operations',
  gpu: 'draws',
  memory: 'bytesVerified',
  media: 'playbackAdvances',
};
export const RATE_UNITS: Record<EngineId, string> = {
  cpu: 'ops/s',
  gpu: 'draws/s',
  memory: 'MiB/s verified',
  media: 'advances/s',
};
export const median = (values: number[]): number => {
  const a = values
    .filter(Number.isFinite)
    .slice()
    .sort((a, b) => a - b);
  return a.length ? (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2 : 0;
};
export const isLive = (session?: Pick<Session, 'status'>): boolean =>
  !!session && ['initialising', 'running', 'paused'].includes(session.status);
export function appendLog(session: Session | HistoryRecord, t: number, kind: string, message: string): void {
  session.logs.push({ at: new Date(t).toISOString(), kind, message: message.slice(0, 2000) });
  if (session.logs.length > EVIDENCE_LIMITS.logs) {
    session.logs.shift();
    session.truncatedLogs++;
  }
}
/**
 * Marks an unfinished record as interrupted; false if it had already ended. Its
 * execution is gone, so it must never be treated as live again.
 */
export function interrupt(session: Session | HistoryRecord, now: number): boolean {
  if (!isLive(session)) return false;
  session.status = 'interrupted';
  session.endReason = session.lastPageHideAt ? 'page_closed' : 'no_clean_shutdown';
  if (session.schemaVersion === 2) {
    session.outcome = 'interrupted';
    session.endedAt = new Date(
      session.lastHeartbeatAt || Date.parse(session.lastCheckpointAt || session.startedAt),
    ).toISOString();
  } else session.endedAt = null;
  for (const id of session.effectiveEngines) session.engines[id].status = 'stopped';
  appendLog(
    session,
    now,
    'interruption',
    'Recovered an unfinished session. The interval after the last committed checkpoint is unknown; no cause can be inferred.',
  );
  return true;
}
export function classifyGap(monotonicDelta: number, wallDelta: number, hidden: boolean): GapCause {
  if (hidden) return 'page_hidden';
  if (wallDelta > ANOMALY_CONFIG.gapMs && monotonicDelta <= ANOMALY_CONFIG.gapMs) return 'suspected_sleep';
  if (monotonicDelta > ANOMALY_CONFIG.gapMs && wallDelta > ANOMALY_CONFIG.gapMs) return 'main_thread_stall';
  return 'unclassified';
}
export function raiseAnomaly(
  session: Session,
  type: string,
  severity: Severity,
  detail: string,
  t: number,
  engine?: EngineId,
  gapCause?: GapCause,
  phase?: string,
): Anomaly {
  const list = (session.anomalies ||= []);
  const previous = [...list]
    .reverse()
    .find(a => a.type === type && a.engine === engine && a.phase === phase && !a.clearedAt);
  if (previous && t - previous.lastSeenAt < ANOMALY_CONFIG.debounceMs) {
    previous.count++;
    previous.lastSeenAt = t;
    if (severity === 'critical') previous.severity = severity;
    return previous;
  }
  const anomaly: Anomaly = {
    id: `${session.id}-${t}-${list.length}-${type}-${engine || 'session'}`,
    sessionId: session.id,
    t,
    lastSeenAt: t,
    type,
    severity,
    detail: detail.slice(0, 2000),
    engine,
    phase,
    gapCause,
    count: 1,
  };
  list.push(anomaly);
  if (list.length > EVIDENCE_LIMITS.anomalies) {
    // Critical evidence outlasts any number of warnings.
    const oldest = list.findIndex(a => a.severity !== 'critical');
    list.splice(Math.max(0, oldest), 1);
    if (session.evidence) session.evidence.anomalyEvictions = (session.evidence.anomalyEvictions || 0) + 1;
  }
  return anomaly;
}
export function clearAnomaly(session: Session, type: string, t: number, engine?: EngineId): boolean {
  let cleared = false;
  for (const a of session.anomalies || [])
    if (a.type === type && a.engine === engine && !a.clearedAt) {
      a.clearedAt = t;
      cleared = true;
    }
  return cleared;
}
export function totals(session: Session): Partial<Record<EngineId, number>> {
  return Object.fromEntries(
    session.effectiveEngines.map(id => [
      id,
      (session.engines[id].counters[RATE_KEYS[id]] || 0) / (id === 'memory' ? 1048576 : 1),
    ]),
  );
}
export class EvidenceSampler {
  private previous?: { now: number; active: number; totals: Partial<Record<EngineId, number>>; phase: string };
  private checkpointPrevious?: { t: number; active: number; totals: Partial<Record<EngineId, number>>; phase: string };
  reset(): void {
    this.previous = this.checkpointPrevious = undefined;
  }
  /** Begins a new rate window, so that no rate spans a pause or a phase change. */
  restart(session: Session, t: number): void {
    this.previous = undefined;
    this.checkpointPrevious = { t, active: session.observedActiveMs, totals: totals(session), phase: session.phase };
  }
  /**
   * True once active time has crossed the next ten-second mark. Marks follow active
   * time, so pauses and phase setup add no points and phases end on a full window.
   */
  due(session: Session): boolean {
    const mark = (active: number) => Math.floor(active / CHECKPOINT_INTERVAL_MS);
    return !!this.checkpointPrevious && mark(session.observedActiveMs) > mark(this.checkpointPrevious.active);
  }
  sample(session: Session, now: number): void {
    if (!session.evidence) return;
    const values = totals(session),
      old = this.previous;
    if (old && now - old.now < 1000) return;
    const progressing =
      session.status === 'running' && old && old.phase === session.phase && session.observedActiveMs > old.active;
    session.evidence.rates = Object.fromEntries(
      session.effectiveEngines.map(id => [
        id,
        progressing ? Math.max(0, (values[id]! - (old.totals[id] || 0)) / ((now - old.now) / 1000)) : 0,
      ]),
    );
    this.previous = { now, active: session.observedActiveMs, totals: values, phase: session.phase };
  }
  checkpoint(session: Session, t: number, visible: boolean, wakeLock: boolean): void {
    const values = totals(session),
      old = this.checkpointPrevious;
    const activeDelta = old ? session.observedActiveMs - old.active : 0;
    // Engines report once a second, so a rate over a much shorter window is mostly noise.
    const comparable = !!old && activeDelta >= 9000 && old.phase === session.phase && session.status === 'running';
    const rates = comparable
      ? Object.fromEntries(
          session.effectiveEngines.map(id => [
            id,
            Math.max(0, (values[id]! - (old!.totals[id] || 0)) / (activeDelta / 1000)),
          ]),
        )
      : {};
    const point: Checkpoint = {
      sessionId: session.id,
      t,
      activeMs: session.observedActiveMs,
      phase: session.phase,
      visible,
      wakeLock,
      rates,
      totals: values,
      verifyFailures: session.evidence?.verifyFailures || 0,
    };
    this.checkpointPrevious = { t, active: session.observedActiveMs, totals: values, phase: session.phase };
    const points = (session.checkpoints ||= []);
    const last = points[points.length - 1];
    if (last?.t === t) points[points.length - 1] = { ...point, rates: { ...last.rates, ...rates } };
    else points.push(point);
    if (points.length > EVIDENCE_LIMITS.checkpoints) {
      points.shift();
      if (session.evidence) session.evidence.checkpointCompactions++;
    }
    if (session.evidence && comparable) {
      const evidence = session.evidence;
      const bucket = {
        fromAt: old!.t,
        toAt: t,
        from: old!.active,
        to: session.observedActiveMs,
        phase: session.phase,
        rates,
        min: { ...rates },
        max: { ...rates },
      };
      evidence.samples.push(bucket);
      if (evidence.samples.length > EVIDENCE_LIMITS.series) {
        const merged = [];
        for (let i = 0; i < evidence.samples.length; i += 2) {
          const a = evidence.samples[i],
            b = evidence.samples[i + 1];
          if (!b) {
            merged.push(a);
            continue;
          }
          const min: Partial<Record<EngineId, number>> = {},
            max: Partial<Record<EngineId, number>> = {},
            percentMin: Partial<Record<EngineId, number>> = {},
            percentMax: Partial<Record<EngineId, number>> = {};
          for (const id of session.effectiveEngines) {
            min[id] = Math.min(a.min[id] || 0, b.min[id] || 0);
            max[id] = Math.max(a.max[id] || 0, b.max[id] || 0);
            const ar = evidence.baselines[a.phase]?.[id],
              br = evidence.baselines[b.phase]?.[id];
            const alo = a.percentMin?.[id] ?? (ar ? ((a.min[id] || 0) / ar) * 100 : undefined),
              blo = b.percentMin?.[id] ?? (br ? ((b.min[id] || 0) / br) * 100 : undefined);
            const ahi = a.percentMax?.[id] ?? (ar ? ((a.max[id] || 0) / ar) * 100 : undefined),
              bhi = b.percentMax?.[id] ?? (br ? ((b.max[id] || 0) / br) * 100 : undefined);
            if (alo !== undefined && blo !== undefined && ahi !== undefined && bhi !== undefined) {
              percentMin[id] = Math.min(alo, blo);
              percentMax[id] = Math.max(ahi, bhi);
            }
          }
          merged.push({
            fromAt: a.fromAt,
            toAt: b.toAt,
            from: a.from,
            to: b.to,
            phase: a.phase === b.phase ? a.phase : 'Mixed',
            rates: b.rates,
            min,
            max,
            percentMin,
            percentMax,
          });
        }
        evidence.samples = merged;
      }
      const warmup = (evidence.warmupSamples[session.phase] ||= {});
      if (
        point.activeMs >= ANOMALY_CONFIG.warmupMs &&
        point.activeMs < ANOMALY_CONFIG.warmupMs + ANOMALY_CONFIG.baselineMs
      ) {
        for (const id of session.effectiveEngines) {
          const samples = (warmup[id] ||= []);
          samples.push(rates[id] || 0);
          if (samples.length > 60) samples.shift();
        }
      }
      if (point.activeMs >= ANOMALY_CONFIG.warmupMs + ANOMALY_CONFIG.baselineMs) {
        const baseline = (evidence.baselines[session.phase] ||= Object.fromEntries(
          session.effectiveEngines.map(id => [id, median(warmup[id] || [])]),
        ));
        for (const id of session.effectiveEngines) {
          if (!baseline[id]) continue;
          const recent = points
            .filter(
              p =>
                p.phase === session.phase &&
                p.activeMs >= point.activeMs - ANOMALY_CONFIG.rollingMs &&
                p.rates[id] !== undefined,
            )
            .map(p => p.rates[id]!);
          this.checkRate(session, id, 1 - median(recent) / baseline[id]!, t);
        }
      }
    }
  }
  /** One episode per engine and phase, open from the first warning until the rate recovers. */
  private checkRate(session: Session, id: EngineId, drop: number, t: number): void {
    const { phase } = session,
      critical = drop >= ANOMALY_CONFIG.criticalDrop,
      detail = `${id}: rolling five-minute median ${Math.round(drop * 100)}% below the ${phase} baseline. Browser rate, not native utilisation.`;
    const open = session.anomalies?.find(
      a => a.type === 'rate_drop' && a.engine === id && a.phase === phase && !a.clearedAt,
    );
    if (!open) {
      if (drop < ANOMALY_CONFIG.warningDrop) return;
      raiseAnomaly(session, 'rate_drop', critical ? 'critical' : 'warning', detail, t, id, undefined, phase);
      appendLog(session, t, 'rate-drop', detail);
    } else if (drop < ANOMALY_CONFIG.clearedDrop) {
      open.clearedAt = t;
      appendLog(session, t, 'anomaly-cleared', `${id}: ${phase} rate-drop condition cleared.`);
    } else {
      open.count++;
      open.lastSeenAt = t;
      if (critical && open.severity !== 'critical') {
        open.severity = 'critical';
        open.detail = detail;
        appendLog(session, t, 'rate-drop', detail);
      }
    }
  }
}
export function gapDuration(session: Session): number {
  return session.gaps.reduce(
    (sum, g) =>
      sum +
      Math.max(
        0,
        Date.parse(
          g.endedAt ||
            new Date(
              session.lastHeartbeatAt || Date.parse(session.lastCheckpointAt || session.startedAt),
            ).toISOString(),
        ) - Date.parse(g.startedAt),
      ),
    0,
  );
}
const OUTCOME_LABELS: Record<NonNullable<Session['outcome']>, string> = {
  completed_clean: 'Completed, no anomalies',
  completed_with_anomalies: 'Completed with anomalies',
  stopped_early: 'Stopped early',
  interrupted: 'Interrupted',
};
/** The recorded outcome when there is one: a history row does not carry the anomalies to derive it from. */
export function outcome(session: Session | HistoryRecord): string {
  const machine = session.outcome ?? machineOutcome(session as Session);
  if (machine) return OUTCOME_LABELS[machine];
  if (session.status === 'completed') return 'Completed, anomaly evidence unavailable';
  return session.status === 'failed' ? 'Initialisation failed' : session.status;
}
export function rateChange(session: Session, id: EngineId, windowMs = 3600000): string {
  if (session.observedActiveMs < windowMs * 2) return 'Insufficient observed time';
  const points = session.checkpoints || [];
  const first = median(
    points
      .filter(
        p =>
          p.activeMs >= (windowMs === 3600000 ? 0 : session.observedActiveMs - windowMs * 2) &&
          p.activeMs <= (windowMs === 3600000 ? windowMs : session.observedActiveMs - windowMs) &&
          p.rates[id] !== undefined,
      )
      .map(p => p.rates[id]!),
  );
  const last = median(
    points
      .filter(p => p.activeMs >= session.observedActiveMs - windowMs && p.rates[id] !== undefined)
      .map(p => p.rates[id]!),
  );
  return first
    ? `${((last / first - 1) * 100).toFixed(1)}% (${windowMs === 3600000 ? 'first/last hour' : 'window halves'})`
    : 'Unavailable';
}

export function machineOutcome(session: Session): Session['outcome'] {
  if (session.status === 'completed') {
    if (!session.anomalies) return undefined;
    return session.anomalies.some(a => a.severity !== 'info') ? 'completed_with_anomalies' : 'completed_clean';
  }
  return session.status === 'stopped' ? 'stopped_early' : session.status === 'interrupted' ? 'interrupted' : undefined;
}
