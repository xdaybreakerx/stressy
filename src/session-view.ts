// Pure wording and derivation for session screens and reports. No DOM access, so the
// headline, band, tab title and Review are computed once and cannot disagree.
import { ANOMALY_CONFIG, RATE_KEYS, RATE_UNITS, rateChange } from './evidence';
import { INPUT_BOUNDS, PROFILE_LABELS } from './profiles';
import {
  ENGINE_IDS,
  type Anomaly,
  type EngineId,
  type Intensity,
  type PauseReason,
  type RunConfig,
  type Session,
} from './types';

export const ENGINE_NAMES: Record<EngineId, string> = { cpu: 'CPU', gpu: 'GPU', memory: 'Memory', media: 'Video' };
export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;
const two = (v: number) => String(v).padStart(2, '0');
const wholeSeconds = (ms: number) => Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
/** Running clock, hh:mm:ss. */
export function formatTime(ms: number): string {
  const n = wholeSeconds(ms);
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(two).join(':');
}
export const durationLabel = (ms: number): string =>
  ms % 3600000 === 0 ? `${ms / 3600000}h` : ms % 60000 === 0 ? `${ms / 60000}m` : `${ms / 1000}s`;
export const formatBytes = (n: number): string =>
  n >= 1024 ** 4
    ? `${(n / 1024 ** 4).toFixed(2)} TiB`
    : n >= 1024 ** 3
      ? `${(n / 1024 ** 3).toFixed(2)} GiB`
      : `${(n / 1024 ** 2).toFixed(0)} MiB`;
/** YYYY-MM-DD HH:MM:SS in local time. */
export function localDateTime(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}
export type HelpOs = 'macos' | 'windows' | 'linux';
export const HELP_OS_ORDER: readonly HelpOs[] = ['macos', 'windows', 'linux'];
/** Best-effort OS hint for help text only. Never gate workloads or record this in reports. */
export function detectHelpOs(
  nav: { userAgentData?: { platform?: string }; platform?: string; userAgent?: string } = typeof navigator ===
  'undefined'
    ? {}
    : (navigator as Navigator & { userAgentData?: { platform?: string } }),
): HelpOs | undefined {
  const primary = (nav.userAgentData?.platform || nav.platform || '').toLowerCase();
  const ua = (nav.userAgent || '').toLowerCase();
  const combined = `${primary} ${ua}`;
  if (!combined.trim() || /iphone|ipad|ipod|android|cros|chrome\s*os/.test(combined)) return undefined;
  const source = primary || ua;
  if (/mac|darwin/.test(source)) return 'macos';
  if (/win/.test(source)) return 'windows';
  if (/linux/.test(source)) return 'linux';
  return undefined;
}
export interface LogWindow {
  from: string;
  to: string;
  range: string;
  commands: Record<HelpOs, string>;
}
/** Local ±3 minute time window around an event, with one runnable command per OS. */
export function logWindow(t: number): LogWindow {
  const from = localDateTime(t - 180000),
    to = localDateTime(t + 180000);
  return {
    from,
    to,
    range: `${from} to ${to} (local time)`,
    commands: {
      macos: `log show --start '${from}' --end '${to}'`,
      windows: `Get-WinEvent -FilterHashtable @{LogName='System','Application'; StartTime=[datetime]'${from}'; EndTime=[datetime]'${to}'}`,
      linux: `journalctl --since '${from}' --until '${to}'`,
    },
  };
}
/** Local time window around an event, with one system-log command per OS on its own line, ready to paste. */
export function logWindowText(t: number): string {
  const w = logWindow(t);
  return [
    w.range,
    'macOS (Terminal):',
    w.commands.macos,
    'Windows (PowerShell):',
    w.commands.windows,
    'Linux (terminal):',
    w.commands.linux,
  ].join('\n');
}
/** h:mm:ss for reports. */
export function formatDuration(ms: number): string {
  const n = wholeSeconds(ms);
  return `${Math.floor(n / 3600)}:${two(Math.floor(n / 60) % 60)}:${two(n % 60)}`;
}
/** Local date, time and UTC offset, so an exported report is unambiguous elsewhere. */
export function localStamp(t: number | string): string {
  const time = new Date(t).getTime();
  if (!Number.isFinite(time)) return 'Unknown';
  const offset = -new Date(time).getTimezoneOffset(),
    size = Math.abs(offset);
  return `${localDateTime(time)} ${offset < 0 ? '-' : '+'}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}
const LIVE = ['initialising', 'running', 'paused'];
/** Time of day, with the date when the run crosses midnight or the time is not today. */
export function timeLabel(t: number | string, s?: Session, now = Date.now()): string {
  const d = new Date(t),
    today = new Date(now).toDateString();
  const end = s && (LIVE.includes(s.status) ? now : s.endedAt || s.lastHeartbeatAt || now);
  const dated =
    d.toDateString() !== today || (!!s && new Date(s.startedAt).toDateString() !== new Date(end!).toDateString());
  const time = d.toLocaleTimeString();
  return dated ? `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${time}` : time;
}

export const recordedAnomalies = (s: Session): Anomaly[] => (s.anomalies || []).filter(a => a.severity !== 'info');
const SEVERITY_RANK = { critical: 0, warning: 1, info: 2 };
const TYPE_RANK: Record<string, number> = {
  verification_failure: 0,
  checkpoint_failure: 1,
  context_lost: 2,
  worker_error: 2,
  engine_error: 2,
};
/** Most serious first: severity, then failure type, then time. */
export const bySeriousness = (a: Anomaly, b: Anomaly): number =>
  SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
  (TYPE_RANK[a.type] ?? 3) - (TYPE_RANK[b.type] ?? 3) ||
  a.t - b.t;

const CHECKPOINTS_FAILING = 'Checkpoints are not being saved';
const PROBLEMS: Record<string, string> = {
  verification_failure: 'verification failed',
  context_lost: 'context lost',
  worker_error: 'worker failed',
  engine_error: 'workload failed',
  rate_drop: 'rate dropped',
};
const problemName = (a: Anomaly): string | undefined =>
  a.engine && PROBLEMS[a.type] ? `${ENGINE_NAMES[a.engine]} ${PROBLEMS[a.type]}` : undefined;
/** The most serious problem that still needs attention, named for the technician. Not a hardware verdict. */
export function currentProblem(s: Session): string | undefined {
  if ((s.checkpointFailures || 0) >= ANOMALY_CONFIG.checkpointFailures) return CHECKPOINTS_FAILING;
  // A verification failure stays evidence after Resume.
  const mismatch = (s.anomalies || []).find(a => a.type === 'verification_failure');
  if (mismatch) return problemName(mismatch) || 'Verification failed';
  if (s.evidence?.verifyFailures) return 'Verification failed';
  const open = (s.anomalies || []).filter(a => a.severity === 'critical' && !a.clearedAt).sort(bySeriousness);
  for (const a of open) {
    const name = problemName(a);
    if (name) return name;
  }
  const failed = ENGINE_IDS.find(id => s.engines[id]?.status === 'error');
  return failed && `${ENGINE_NAMES[failed]} workload failed`;
}

/** Facts that history rows keep as well as full sessions. */
type FinishedFacts = Pick<Session, 'status' | 'schemaVersion' | 'observedActiveMs' | 'evidence'>;
/** Slowdown detection needs a baseline; without one, "no anomalies" says nothing about slowdown. */
export const slowdownCheckRan = (s: FinishedFacts): boolean =>
  Object.values(s.evidence?.baselines || {}).some(phase => Object.values(phase).some(rate => rate! > 0));
export function slowdownReason(s: FinishedFacts): string {
  if (s.schemaVersion === 1) return 'legacy record';
  return s.observedActiveMs <= ANOMALY_CONFIG.warmupMs + ANOMALY_CONFIG.baselineMs
    ? 'needs over 15 min'
    : 'no baseline recorded';
}
/** Qualifies a finished run's outcome when the slowdown check never ran. */
export const slowdownNote = (s: FinishedFacts): string =>
  ['completed', 'stopped', 'interrupted'].includes(s.status) && !slowdownCheckRan(s)
    ? `slowdown check not run (${slowdownReason(s)})`
    : '';

const PAUSE_LABELS: Record<PauseReason, string> = {
  user: 'Paused by technician',
  page_hidden: 'Page was hidden',
  wake_lock_lost: 'Wake lock lost',
  suspected_sleep: 'Suspected sleep',
  unknown_auto: 'Workload needs attention',
};
function pauseLabel(s: Session): string {
  const reason = s.pauseReason || 'unknown_auto';
  if (reason === 'unknown_auto') {
    const stall = (s.anomalies || []).filter(a => a.type === 'engine_stall' && !a.clearedAt).pop();
    if (stall?.engine) return `${ENGINE_NAMES[stall.engine]} stopped progressing`;
  }
  return PAUSE_LABELS[reason] || PAUSE_LABELS.unknown_auto;
}

export type BandState = 'info' | 'ok' | 'warn' | 'crit' | 'paused';
export interface SessionSummary {
  status: string;
  state: BandState;
  title: string;
  /** Screen-reader alert text; empty when nothing needs announcing. */
  alert: string;
}
/** Status line, band colour, tab title and alert for one session, from one set of facts. */
export function describeSession(s?: Session): SessionSummary {
  const summary = (status: string, state: BandState, title: string, alert = ''): SessionSummary => ({
    status,
    state,
    title: title ? `${title} · Stressy` : 'Stressy · Local workload testing',
    alert,
  });
  if (!s) return summary('Configure a session', 'info', '');
  const anomalies = recordedAnomalies(s),
    critical = anomalies.filter(a => a.severity === 'critical').length,
    problem = currentProblem(s),
    count = anomalies.length
      ? `${plural(anomalies.length, 'recorded anomaly', 'recorded anomalies')} (${critical} critical)`
      : '',
    severity: BandState | undefined = problem || critical ? 'crit' : anomalies.length ? 'warn' : undefined,
    alert =
      problem === CHECKPOINTS_FAILING
        ? `${CHECKPOINTS_FAILING}. Export before leaving.`
        : problem
          ? `${problem}.`
          : s.status === 'interrupted'
            ? 'Recovered interrupted session. The trailing interval is unknown.'
            : '';
  const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' · ');
  switch (s.status) {
    case 'initialising':
      return summary(join('◌ INITIALISING', problem), severity || 'info', '', alert);
    case 'running':
      return summary(
        join('● RUNNING', problem, count || (problem ? '' : 'No recorded anomalies')),
        severity || 'ok',
        anomalies.length || problem ? `⚠ ${anomalies.length || problem}` : `● ${formatTime(s.observedActiveMs)}`,
        alert,
      );
    case 'paused':
      // A failure outranks the pause it caused.
      if (problem) return summary(join('⛔ PAUSED', problem), 'crit', `⚠ ${problem}`, alert);
      return summary(
        join('⏸ PAUSED', pauseLabel(s), critical ? `${critical} critical recorded` : ''),
        critical ? 'crit' : 'paused',
        critical ? `⚠ Paused · ${critical} critical` : '⏸ Paused',
        alert,
      );
    case 'failed':
      return summary(join('⛔ INITIALISATION FAILED', problem), 'crit', `⚠ ${problem || 'Start failed'}`, alert);
  }
  const note = slowdownNote(s),
    flagged = problem || anomalies.length;
  if (s.status === 'completed')
    return summary(
      join(
        `${flagged ? '⚠' : '✓'} COMPLETE`,
        problem,
        count || (problem || s.schemaVersion === 1 ? '' : 'No recorded anomalies'),
        note,
      ),
      // Green only when every check, including slowdown, actually ran.
      severity || (note ? 'info' : 'ok'),
      problem ? `⚠ ${problem}` : anomalies.length ? `⚠ Complete · ${anomalies.length}` : '✓ Complete',
      alert,
    );
  if (s.status === 'stopped')
    return summary(
      join('■ STOPPED EARLY', problem, count, note),
      severity || 'info',
      problem ? `⚠ ${problem}` : anomalies.length ? `⚠ Stopped · ${anomalies.length}` : '■ Stopped early',
      alert,
    );
  return summary(
    join('⛔ INTERRUPTED', 'ended unexpectedly', problem, note),
    'crit',
    problem ? `⚠ ${problem}` : '✖ Interrupted',
    alert,
  );
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
/** Signed percentage with a real minus sign for display. */
const signed = (value: number) => `${value < 0 ? '−' : '+'}${Math.abs(value).toFixed(1)}%`;
/** Adds the missing plus sign to a rate-change description. */
export const signedChange = (change: string): string => (/^(?!0\.0%)\d/.test(change) ? `+${change}` : change);
export type Measure = [value: string, unit: string];
export interface EngineRow {
  state: string;
  error: string;
  total: Measure;
  rate: Measure;
  delta: string;
  deltaTitle: string;
  down: boolean;
}
export function engineRow(s: Session, id: EngineId, review: boolean): EngineRow {
  const record = s.engines[id],
    c = record.counters,
    unit = id === 'memory' ? 'MiB/s' : RATE_UNITS[id],
    amount = (v: number) => (id === 'cpu' ? `${(v / 1e6).toFixed(1)}M` : v.toFixed(1));
  const total: Measure =
    id === 'cpu'
      ? [compact.format(c.operations || 0), 'ops']
      : id === 'gpu'
        ? [Math.floor(c.confirmedFences || 0).toLocaleString(), 'fences']
        : id === 'memory'
          ? [formatBytes(c.bytesVerified || 0), '']
          : [Math.floor(c.playbackAdvances || 0).toLocaleString(), 'advances'];
  const row: EngineRow = {
    state: record.status[0].toUpperCase() + record.status.slice(1),
    error: errorText(record.error || s.omissions?.[id] || ''),
    total,
    rate: ['—', ''],
    delta: '—',
    deltaTitle: '',
    down: false,
  };
  if (review) {
    const work = (c[RATE_KEYS[id]] || 0) / (id === 'memory' ? 1048576 : 1),
      description = rateChange(s, id),
      match = /^-?[\d.]+(?=%)/.exec(description),
      change = match ? Number(match[0]) : undefined;
    if (s.observedActiveMs > 0) row.rate = [amount(work / (s.observedActiveMs / 1000)), unit];
    if (change !== undefined) row.delta = signed(change);
    row.deltaTitle = change === undefined ? description : 'First-hour to last-hour rate change';
    row.down = change !== undefined && change <= -20;
    return row;
  }
  // The sampler reports zero while paused and across a phase change: nothing comparable, not a 100% drop.
  const current = s.evidence?.rates[id] || 0;
  if (s.status !== 'running' || record.status !== 'running' || !(current > 0)) return row;
  const baseline = s.evidence?.baselines[s.phase]?.[id],
    change = baseline ? (current / baseline) * 100 - 100 : undefined;
  row.rate = [amount(current), unit];
  row.delta = change === undefined ? 'forming' : signed(change);
  row.deltaTitle =
    change === undefined ? 'Baseline forms after 15 minutes of observed time' : 'Rate versus this phase baseline';
  row.down = change !== undefined && change <= -20;
  return row;
}

/** A caught value as a sentence, without the "Error:" prefix. */
export const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error: /, '');

export type FieldId = keyof typeof INPUT_BOUNDS;
const FIELD_LABELS: Record<FieldId, string> = {
  seconds: 'Custom duration',
  workers: 'CPU workers',
  duty: 'CPU duty cycle',
  resolution: 'Render size',
  complexity: 'Shader iterations',
  passes: 'GPU passes/frame',
  memory: 'Memory target',
  streams: 'Video streams',
  seed: 'Workload seed',
};
const FIELD_UNITS: Partial<Record<FieldId, string>> = { seconds: ' seconds', duty: ' %', resolution: ' px' };
/** What to enter, in the field's own units. */
export function fieldProblem(id: FieldId): string {
  const [min, max, step] = INPUT_BOUNDS[id];
  return id === 'memory'
    ? `${FIELD_LABELS[id]}: enter ${min} to ${max} MiB, in steps of ${step}.`
    : `${FIELD_LABELS[id]}: enter a whole number from ${min} to ${max}${FIELD_UNITS[id] || ''}.`;
}
/** The first out-of-range value of a configuration, worded for its form field. */
export function configProblem(c: RunConfig): string | undefined {
  const s = c.settings || ({} as RunConfig['settings']);
  const values: Record<FieldId, number> = {
    seconds: c.durationMs / 1000,
    workers: s.workers,
    duty: s.dutyCycle * 100,
    resolution: s.resolution,
    complexity: s.complexity,
    passes: s.passes,
    memory: s.memoryMiB,
    streams: s.streams,
    seed: c.seed,
  };
  const bad = (Object.keys(values) as FieldId[]).find(id => {
    const [min, max, step] = INPUT_BOUNDS[id],
      v = values[id],
      fractional = id === 'seconds' || id === 'duty';
    return !(v >= min && v <= max) || (!fractional && !Number.isInteger(v)) || (id === 'memory' && v % step !== 0);
  });
  return bad && fieldProblem(bad);
}

export const intensityLabel = (intensity: Intensity): string =>
  intensity === 'extra-high' ? 'Extra high' : intensity[0].toUpperCase() + intensity.slice(1);
/** Fields an imported recipe would change, using the form's labels. */
export function recipeChanges(current: RunConfig, next: RunConfig): string[] {
  const describe = (c: RunConfig): [string, string][] => [
    ['Workload profile', PROFILE_LABELS[c.profile]],
    ['Intensity', intensityLabel(c.intensity)],
    ['Active duration', formatDuration(c.durationMs)],
    ['CPU workers', String(c.settings.workers)],
    ['CPU duty cycle (%)', String(Math.round(c.settings.dutyCycle * 100))],
    ['Render size (px)', String(c.settings.resolution)],
    ['Shader iterations', String(c.settings.complexity)],
    ['GPU passes/frame', String(c.settings.passes)],
    ['Memory target (MiB)', String(c.settings.memoryMiB)],
    ['Memory access', c.settings.memoryPattern === 'random' ? 'Seeded permutation' : 'Sequential'],
    ['Cycle memory allocations', c.settings.churn ? 'On' : 'Off'],
    ['Video streams', String(c.settings.streams)],
    ['Workload seed', String(c.seed)],
  ];
  const before = describe(current);
  return describe(next).flatMap(([label, value], i) =>
    value === before[i][1] ? [] : [`${label}: ${before[i][1]} → ${value}`],
  );
}

const CHECK_LABELS: Record<string, string> = {
  cpu: 'CPU',
  gpu: 'GPU',
  memory: 'Memory',
  media: 'Video',
  storage: 'Local storage',
  wakeLock: 'Screen wake lock',
  'storage persistence': 'Persistent storage',
  'single-tab ownership': 'Single tab',
};
/** Says when a browser's graphics name is hidden or shortened. It never infers a card from one. */
export function graphicsLabel(name: string | undefined): string {
  if (name === undefined) return 'Not recorded';
  if (!name) return 'The browser gave no name';
  // Stand-ins: Safari's, Firefox's when resisting fingerprinting or unable to classify, and the WebGL default.
  if (/^(apple gpu|mozilla|webkit webgl)$|generic renderer/i.test(name))
    return `Hidden by the browser (it reports only “${name}”)`;
  // Firefox replaces the model with a representative of a group.
  if (name.endsWith(', or similar'))
    return `${name} (shortened by the browser to a group of similar cards; the actual card may differ)`;
  return name.endsWith('…') ? `${name} (name cut to fit)` : name;
}
/** Every graphics name a run recorded. */
export function runGraphics(s: Session): string {
  if (s.graphics?.length) return s.graphics.map(graphicsLabel).join('; then ');
  return s.effectiveEngines.includes('gpu') ? graphicsLabel(undefined) : 'Not recorded (no GPU workload)';
}
/** Pre-flight keys are kept in exported records; only the screen wording differs. */
export const checkLabel = (check: string): string => CHECK_LABELS[check] || check;
