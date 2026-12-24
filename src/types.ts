export const ENGINE_IDS = ['cpu', 'gpu', 'memory', 'media'] as const;
export type EngineId = (typeof ENGINE_IDS)[number];
export type Capability = { available: boolean; reason: string; graphics?: string };
export type Capabilities = Record<EngineId | 'storage' | 'wakeLock' | 'offline', Capability>;
export type ProfileId = 'combined' | 'compute' | 'dynamic' | 'cpu' | 'gpu' | 'memory' | 'media' | 'endurance';
export type Intensity = 'low' | 'medium' | 'high' | 'extra-high';
export interface EngineConfig {
  workers: number;
  dutyCycle: number;
  resolution: number;
  complexity: number;
  passes: number;
  memoryMiB: number;
  memoryPattern: 'sequential' | 'random';
  churn: boolean;
  streams: number;
}
export interface RunConfig {
  profile: ProfileId;
  presetVersion: 1 | 2 | 3 | 4;
  durationMs: number;
  intensity: Intensity;
  seed: number;
  engines: EngineId[];
  settings: EngineConfig;
}
export interface EngineEvent {
  sessionId: string;
  engine: EngineId;
  kind: 'activity' | 'error';
  counters?: Record<string, number>;
  /** Age of the oldest required stream's or worker's observed progress, rather than event delivery time. */
  progressAgeMs?: number;
  message?: string;
}
export interface Engine {
  readonly id: EngineId;
  /** Graphics name of the context last started, as the browser gives it; empty if it gave none. */
  readonly graphics?: string;
  probe(): Promise<Capability>;
  start(sessionId: string, config: EngineConfig, seed: number): Promise<void>;
  /** Stops work until the engine is started again; Resume always restarts engines. */
  pause(): void;
  stop(): Promise<void>;
  dispose(): void;
  onEvent(listener: (event: EngineEvent) => void): void;
}
export type SessionStatus = 'initialising' | 'running' | 'paused' | 'completed' | 'stopped' | 'interrupted' | 'failed';
export interface SessionLog {
  at: string;
  kind: string;
  message: string;
}
export interface EngineRecord {
  status: 'omitted' | 'initialising' | 'running' | 'paused' | 'stopped' | 'error';
  lastActivityAt: string | null;
  counters: Record<string, number>;
  error?: string;
}
export type PauseReason = 'user' | 'page_hidden' | 'wake_lock_lost' | 'suspected_sleep' | 'unknown_auto';
export type GapCause = 'page_hidden' | 'suspected_sleep' | 'main_thread_stall' | 'unclassified';
export type Severity = 'info' | 'warning' | 'critical';
export interface Gap {
  startedAt: string;
  endedAt: string | null;
  reason: string;
  cause?: GapCause;
  pauseReason?: PauseReason;
}
export interface Anomaly {
  id: string;
  sessionId: string;
  t: number;
  type: string;
  engine?: EngineId;
  /** Set where the condition belongs to one phase, such as a rate drop against that phase's baseline. */
  phase?: string;
  severity: Severity;
  detail: string;
  gapCause?: GapCause;
  clearedAt?: number;
  count: number;
  lastSeenAt: number;
}
export interface Checkpoint {
  sessionId: string;
  t: number;
  activeMs: number;
  phase: string;
  visible: boolean;
  wakeLock: boolean;
  rates: Partial<Record<EngineId, number>>;
  totals: Partial<Record<EngineId, number>>;
  verifyFailures: number;
}
export interface SeriesBucket {
  percentMin?: Partial<Record<EngineId, number>>;
  percentMax?: Partial<Record<EngineId, number>>;
  fromAt?: number;
  toAt?: number;
  from: number;
  to: number;
  phase: string;
  rates: Partial<Record<EngineId, number>>;
  min: Partial<Record<EngineId, number>>;
  max: Partial<Record<EngineId, number>>;
}
export interface Fingerprint {
  appVersion: string;
  profileId: ProfileId;
  intensity: Intensity;
  durationMs: number;
  resolved: EngineConfig;
  seed: number;
  configHash: string;
}
export interface SessionEvidence {
  samples: SeriesBucket[];
  baselines: Record<string, Partial<Record<EngineId, number>>>;
  warmupSamples: Record<string, Partial<Record<EngineId, number[]>>>;
  rates: Partial<Record<EngineId, number>>;
  verifyFailures: number;
  checkpointCompactions: number;
  /** Anomalies dropped at the retention cap; absent when none were. */
  anomalyEvictions?: number;
}
export type ServingMode = 'development' | 'production' | 'unknown';
export interface Session {
  outcome?: 'completed_clean' | 'completed_with_anomalies' | 'stopped_early' | 'interrupted';
  simulation?: boolean;
  schemaVersion: 1 | 2;
  id: string;
  appVersion: string;
  buildId: string;
  config: RunConfig;
  effectiveEngines: EngineId[];
  omissions: Partial<Record<EngineId, string>>;
  /** Graphics names of the contexts that ran, one per change; absent if none was recorded. */
  graphics?: string[];
  capabilities: Capabilities;
  status: SessionStatus;
  startedAt: string;
  endedAt: string | null;
  lastCheckpointAt: string | null;
  observedActiveMs: number;
  wallDurationMs: number;
  phase: string;
  engines: Record<EngineId, EngineRecord>;
  gaps: Gap[];
  logs: SessionLog[];
  truncatedLogs: number;
  notes: string;
  environment: {
    userAgent: string;
    logicalProcessorHint: number;
    os: 'unknown';
    architecture: 'unknown';
    servingMode?: ServingMode;
  };
  interpretation: string;
  fingerprint?: Fingerprint;
  jobRef?: string;
  checklistAck?: string[];
  observation?: { tag: 'reproduced' | 'not_reproduced' | 'inconclusive'; setAt: number };
  marks?: { id: string; t: number; activeMs: number; note?: string }[];
  anomalies?: Anomaly[];
  checkpoints?: Checkpoint[];
  evidence?: SessionEvidence;
  lastHeartbeatAt?: number;
  lastPageHideAt?: number;
  lastVisibilityChangeAt?: number;
  pauseReason?: PauseReason;
  endReason?: 'completed' | 'user_stop' | 'page_closed' | 'no_clean_shutdown';
  checkpointFailures?: number;
  preflight?: { check: string; result: 'pass' | 'warn' | 'fail'; detail: string }[];
}
/**
 * A history row. Points and anomalies are stored separately, so only the stored
 * `outcome` is known. Their impossible types stop a row being used as a Session.
 */
export type HistoryRecord = Omit<Session, 'checkpoints' | 'anomalies'> & {
  checkpoints?: 'not loaded';
  anomalies?: 'not loaded';
};
