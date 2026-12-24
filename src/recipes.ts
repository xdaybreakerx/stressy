import { gapDuration, outcome, rateChange } from './evidence';
import { validateConfig } from './profiles';
import {
  bySeriousness,
  configProblem,
  errorText,
  formatDuration,
  localStamp,
  recordedAnomalies,
  runGraphics,
  signedChange,
  slowdownNote,
} from './session-view';
import type { Fingerprint, RunConfig, Session } from './types';

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
// Synchronous SHA-256 keeps fingerprint creation out of the media-start user gesture.
// Verified against Node crypto/standard vectors; SubtleCrypto is used for recipe validation when available.
export function sha256(value: string): string {
  const bytes = new TextEncoder().encode(value),
    length = Math.ceil((bytes.length + 9) / 64) * 64,
    data = new Uint8Array(length);
  data.set(bytes);
  data[bytes.length] = 128;
  const view = new DataView(data.buffer);
  view.setUint32(length - 4, bytes.length * 8);
  const k = Array.from({ length: 64 }, () => 0),
    h: number[] = [];
  let n = 2,
    i = 0;
  while (i < 64) {
    let prime = true;
    for (let d = 2; d * d <= n; d++)
      if (n % d === 0) {
        prime = false;
        break;
      }
    if (prime) {
      if (i < 8) h.push(((Math.sqrt(n) % 1) * 4294967296) >>> 0);
      k[i++] = ((Math.cbrt(n) % 1) * 4294967296) >>> 0;
    }
    n++;
  }
  const rotr = (v: number, n: number) => (v >>> n) | (v << (32 - n)),
    w = new Uint32Array(64);
  for (let offset = 0; offset < length; offset += 64) {
    for (let j = 0; j < 16; j++) w[j] = view.getUint32(offset + j * 4);
    for (let j = 16; j < 64; j++) {
      const a = w[j - 15],
        b = w[j - 2];
      w[j] =
        (w[j - 16] + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + w[j - 7] + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10))) >>>
        0;
    }
    let [a, b, c, d, e, f, g, z] = h;
    for (let j = 0; j < 64; j++) {
      const t = (z + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + k[j] + w[j]) >>> 0,
        u = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      z = g;
      g = f;
      f = e;
      e = (d + t) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t + u) >>> 0;
    }
    [a, b, c, d, e, f, g, z].forEach((v, j) => {
      h[j] = (h[j] + v) >>> 0;
    });
  }
  return h.map(n => n.toString(16).padStart(8, '0')).join('');
}
export function fingerprint(config: RunConfig, appVersion: string): Fingerprint {
  const fields = {
    appVersion,
    profileId: config.profile,
    intensity: config.intensity,
    durationMs: config.durationMs,
    resolved: { ...config.settings },
    seed: config.seed,
  };
  return { ...fields, configHash: sha256(canonical(fields)).slice(0, 12) };
}
export function recipe(config: RunConfig, appVersion: string): object {
  return { schema: 'stressy.recipe/1', appVersion, config };
}
export async function parseRecipe(
  raw: string,
): Promise<{ config: RunConfig; appVersion: string; fingerprint: Fingerprint }> {
  if (new TextEncoder().encode(raw).byteLength > 16384) throw new Error('Recipe is too large (16 KiB limit).');
  const value = JSON.parse(raw);
  if (
    value?.schema !== 'stressy.recipe/1' ||
    typeof value.appVersion !== 'string' ||
    value.appVersion.length > 40 ||
    !value.config
  )
    throw new Error('Unsupported recipe schema.');
  const c = value.config as RunConfig;
  try {
    validateConfig(c);
  } catch (error) {
    const problem = configProblem(c);
    throw problem ? new Error(problem) : error;
  }
  const allowed = ['profile', 'presetVersion', 'durationMs', 'intensity', 'seed', 'engines', 'settings'];
  if (
    Object.keys(c).some(k => !allowed.includes(k)) ||
    Object.keys(value).some(k => !['schema', 'appVersion', 'config'].includes(k))
  )
    throw new Error('Recipe contains unsupported or private fields.');
  const settingKeys = [
    'workers',
    'dutyCycle',
    'resolution',
    'complexity',
    'passes',
    'memoryMiB',
    'memoryPattern',
    'churn',
    'streams',
  ];
  if (Object.keys(c.settings).some(k => !settingKeys.includes(k))) throw new Error('Unknown recipe setting.');
  const result = fingerprint(c, value.appVersion);
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(fieldsForHash(result))));
    result.configHash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 12);
  }
  return { config: JSON.parse(JSON.stringify(c)), appVersion: value.appVersion, fingerprint: result };
}
export function servingModeLabel(mode: Session['environment']['servingMode']): string {
  return mode === 'development' ? 'Development server' : mode === 'production' ? 'Production build' : 'Unknown';
}
export function reportText(s: Session): string {
  const events = recordedAnomalies(s).sort(bySeriousness),
    legacy = s.schemaVersion === 1,
    note = slowdownNote(s);
  // A bounded one-page overview; JSON retains the complete notes and evidence.
  const excerpt = (value: string, length: number) =>
    value.replace(/\s+/g, ' ').slice(0, length) + (value.replace(/\s+/g, ' ').length > length ? '…' : '');
  const settings = s.config.settings;
  return [
    s.simulation ? 'STRESSY SIMULATED RUN REPORT — NO PHYSICAL EVIDENCE' : 'STRESSY RUN REPORT',
    `Job reference: ${s.jobRef || 'Not supplied'}`,
    'Machine / OS: unknown (record externally; browser identity is unreliable)',
    `Graphics (as named by the browser): ${runGraphics(s)}`,
    `Protocol: ${s.config.profile}, ${s.config.intensity}, ${formatDuration(s.config.durationMs)} planned`,
    `Seed ${s.config.seed}; hash ${s.fingerprint?.configHash || 'Legacy'}; app ${s.appVersion}, build ${s.buildId}; serving mode ${servingModeLabel(s.environment?.servingMode)}`,
    `Resolved: ${settings.workers} workers, ${settings.dutyCycle * 100}% duty, ${settings.resolution}px, ${settings.complexity} iterations, ${settings.passes} passes`,
    `Memory ${settings.memoryMiB} MiB / ${settings.memoryPattern}, churn ${settings.churn}; ${settings.streams} video streams`,
    `Started: ${localStamp(s.startedAt)}`,
    `Ended / last committed heartbeat: ${s.endedAt ? localStamp(s.endedAt) : 'Unknown'} / ${s.lastHeartbeatAt ? localStamp(s.lastHeartbeatAt) : 'Unknown'}`,
    `Outcome: ${outcome(s)} (no hardware verdict)`,
    ...(note ? [`Note: ${note}`] : []),
    `Observed active: ${formatDuration(s.observedActiveMs)} of ${formatDuration(s.config.durationMs)} planned; wall ${formatDuration(s.wallDurationMs)}`,
    `Gaps: ${s.gaps.length}, ${formatDuration(gapDuration(s))} recorded; unknown trailing time remains unknown`,
    `Verification failures: ${s.evidence?.verifyFailures ?? 'Not recorded (legacy)'}`,
    `First-hour to last-hour rate change: ${s.effectiveEngines.map(id => `${id.toUpperCase()} ${signedChange(rateChange(s, id))}`).join('; ')}`,
    legacy
      ? 'Anomalies: not recorded (legacy)'
      : `Anomalies (most serious first): ${events.filter(a => a.severity === 'critical').length} critical, ${events.filter(a => a.severity === 'warning').length} warning`,
    ...events
      .slice(0, 5)
      .map(a => `${localStamp(a.t)} · ${a.engine || 'Session'} · ${a.severity} · ${excerpt(errorText(a.detail), 140)}`),
    ...(events.length > 5 ? [`${events.length - 5} additional anomalies in JSON export`] : []),
    `Marks: ${(s.marks || []).length}; ${
      (s.marks || [])
        .slice(0, 3)
        .map(m => `${localStamp(m.t)} ${excerpt(m.note || '', 80)}`)
        .join('; ') || 'None'
    }`,
    `Preparation acknowledged: ${s.checklistAck?.join(', ') || 'None'}`,
    `Technician observation: ${s.observation?.tag || 'Not recorded'}`,
    `Notes (excerpt): ${excerpt(s.notes, 600) || 'None'}`,
    'Full notes, marks, configuration, checkpoints and anomaly detail are in the JSON export.',
    'Limits: browser workload evidence, no diagnostic verdict. No temperature, fan or system log data.',
    'Interruption causes, physical utilisation and physical RAM coverage are not established.',
  ].join('\n');
}

function fieldsForHash({ configHash: _, ...fields }: Fingerprint): object {
  return fields;
}
