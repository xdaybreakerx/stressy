import { describe, expect, it } from 'vitest';
import {
  configProblem,
  describeSession,
  detectHelpOs,
  engineRow,
  errorText,
  recipeChanges,
  formatDuration,
  formatTime,
  graphicsLabel,
  localStamp,
  logWindow,
  logWindowText,
  signedChange,
  slowdownNote,
  timeLabel,
} from '../../src/session-view';
import { parseRecipe, recipe, reportText } from '../../src/recipes';
import { raiseAnomaly } from '../../src/evidence';
import { preset } from '../../src/profiles';
import type { Session } from '../../src/types';

function session(patch: Partial<Session> = {}): Session {
  const engine = () => ({ status: 'running' as const, lastActivityAt: null, counters: {} });
  return {
    schemaVersion: 2,
    id: 'test',
    appVersion: 'test',
    buildId: 'build',
    config: {
      profile: 'combined',
      presetVersion: 2,
      durationMs: 7200000,
      intensity: 'medium',
      seed: 1,
      engines: ['cpu', 'gpu', 'memory', 'media'],
      settings: preset('medium', 4),
    },
    effectiveEngines: ['cpu', 'memory'],
    omissions: {},
    status: 'running',
    startedAt: new Date(2026, 11, 24, 9, 0, 0).toISOString(),
    endedAt: null,
    observedActiveMs: 1000000,
    wallDurationMs: 1000000,
    phase: 'Sustained',
    engines: { cpu: engine(), gpu: engine(), memory: engine(), media: engine() },
    gaps: [],
    logs: [],
    notes: '',
    environment: { userAgent: '', logicalProcessorHint: 1, os: 'unknown', architecture: 'unknown' },
    anomalies: [],
    checkpoints: [],
    evidence: {
      samples: [],
      baselines: { Sustained: { cpu: 100 } },
      warmupSamples: {},
      rates: {},
      verifyFailures: 0,
      checkpointCompactions: 0,
    },
    ...patch,
  } as Session;
}
const noBaseline = (patch: Partial<Session> = {}) => {
  const s = session(patch);
  s.evidence!.baselines = {};
  return s;
};

describe('status, band and title', () => {
  it('does not report a clean green completion when the slowdown check never ran', () => {
    const short = noBaseline({ status: 'completed', observedActiveMs: 900000 });
    expect(describeSession(short).status).toBe(
      '✓ COMPLETE · No recorded anomalies · slowdown check not run (needs over 15 min)',
    );
    expect(describeSession(short).state).toBe('info');
    const long = session({ status: 'completed' });
    expect(describeSession(long)).toMatchObject({ status: '✓ COMPLETE · No recorded anomalies', state: 'ok' });
    // A long run without a baseline (for example no checkpoint storage) gives a different reason.
    expect(slowdownNote(noBaseline({ status: 'completed', observedActiveMs: 3600000 }))).toContain(
      'no baseline recorded',
    );
    expect(slowdownNote(noBaseline({ status: 'completed', schemaVersion: 1 }))).toContain('legacy');
    // Only a finished run is qualified; a running one may still form its baseline.
    expect(slowdownNote(noBaseline({ status: 'running' }))).toBe('');
  });
  it('never colours an early stop green', () => {
    expect(describeSession(session({ status: 'stopped' })).state).toBe('info');
  });
  it('lets a verification failure outrank the pause it caused and stay named after Resume', () => {
    const s = session({ status: 'paused', pauseReason: 'unknown_auto' });
    s.engines.memory.status = 'error';
    s.evidence!.verifyFailures = 1;
    raiseAnomaly(s, 'verification_failure', 'critical', 'mismatch', 1000, 'memory');
    expect(describeSession(s)).toEqual({
      status: '⛔ PAUSED · Memory verification failed',
      state: 'crit',
      title: '⚠ Memory verification failed · Stressy',
      alert: 'Memory verification failed.',
    });
    s.status = 'running';
    s.engines.memory.status = 'running';
    expect(describeSession(s).status).toContain('Memory verification failed · 1 recorded anomaly (1 critical)');
    s.status = 'completed';
    expect(describeSession(s).status.startsWith('⚠ COMPLETE · Memory verification failed')).toBe(true);
  });
  it('names engine errors, and an ordinary pause stays ordinary', () => {
    const s = session({ status: 'paused', pauseReason: 'user' });
    expect(describeSession(s)).toMatchObject({
      status: '⏸ PAUSED · Paused by technician',
      state: 'paused',
      title: '⏸ Paused · Stressy',
      alert: '',
    });
    raiseAnomaly(s, 'context_lost', 'critical', 'lost', 1000, 'gpu');
    expect(describeSession(s).status).toBe('⛔ PAUSED · GPU context lost');
    // Cleared by Resume: still counted as critical, no longer named.
    s.anomalies![0].clearedAt = 2000;
    expect(describeSession(s)).toMatchObject({
      status: '⏸ PAUSED · Paused by technician · 1 critical recorded',
      state: 'crit',
    });
  });
  it('names a stalled engine and a failed checkpoint', () => {
    const s = session({ status: 'paused', pauseReason: 'unknown_auto' });
    raiseAnomaly(s, 'engine_stall', 'warning', 'stall', 1000, 'cpu');
    expect(describeSession(s).status).toBe('⏸ PAUSED · CPU stopped progressing');
    s.checkpointFailures = 3;
    expect(describeSession(s).status).toBe('⛔ PAUSED · Checkpoints are not being saved');
  });
});

describe('engine rows', () => {
  it('shows no rate or change unless running with a comparable sample', () => {
    const s = session();
    s.evidence!.rates = { cpu: 50 };
    expect(engineRow(s, 'cpu', false)).toMatchObject({ delta: '−50.0%', down: true });
    // The sampler reports zero across a phase change.
    s.evidence!.rates = { cpu: 0 };
    expect(engineRow(s, 'cpu', false)).toMatchObject({ rate: ['—', ''], delta: '—', down: false });
    s.evidence!.rates = { cpu: 50 };
    s.status = 'paused';
    s.engines.cpu.status = 'paused';
    expect(engineRow(s, 'cpu', false)).toMatchObject({ rate: ['—', ''], delta: '—' });
  });
  it('shows the recorded reason for an omitted engine in an old session', () => {
    const s = session({ omissions: { gpu: 'WebGL2 unavailable' } });
    s.engines.gpu.status = 'omitted';
    expect(engineRow(s, 'gpu', false).error).toBe('WebGL2 unavailable');
  });
  it('drops the Error: prefix', () => {
    const s = session();
    s.engines.cpu.error = 'Error: worker crashed';
    expect(engineRow(s, 'cpu', false).error).toBe('worker crashed');
  });
});

describe('report text', () => {
  it('lists the most serious anomalies first with local time, offset and h:mm:ss', () => {
    const s = noBaseline({ status: 'completed', observedActiveMs: 900000, wallDurationMs: 3723000 });
    s.config.durationMs = 900000;
    const start = Date.parse(s.startedAt);
    for (let i = 0; i < 6; i++) raiseAnomaly(s, `gap${i}`, 'warning', `early warning ${i}`, start + i * 100000, 'cpu');
    raiseAnomaly(s, 'rate_drop', 'critical', 'rate', start + 700000, 'cpu');
    raiseAnomaly(s, 'verification_failure', 'critical', 'mismatch', start + 800000, 'memory');
    const report = reportText(s);
    const listed = report.split('\n').filter(line => / · (critical|warning) · /.test(line));
    expect(listed).toHaveLength(5);
    expect(listed[0]).toContain('mismatch');
    expect(listed[1]).toContain('rate');
    expect(listed[0]).toContain(localStamp(start + 800000));
    expect(localStamp(start)).toMatch(/^2026-12-24 09:00:00 [+-]\d\d:\d\d$/);
    expect(report).toContain('Note: slowdown check not run (needs over 15 min)');
    expect(report).toContain('Observed active: 0:15:00 of 0:15:00 planned; wall 1:02:03');
    expect(report).toContain('3 additional anomalies');
  });
  it('signs rate changes', () => {
    expect(signedChange('10.7% (first/last hour)')).toBe('+10.7% (first/last hour)');
    expect(signedChange('-10.7% (x)')).toBe('-10.7% (x)');
    expect(signedChange('0.0% (x)')).toBe('0.0% (x)');
    expect(signedChange('0.5%')).toBe('+0.5%');
    expect(signedChange('Insufficient observed time')).toBe('Insufficient observed time');
  });
});

describe('time formats', () => {
  it('formats clocks and durations', () => {
    expect(formatTime(4000)).toBe('00:00:04');
    expect(formatDuration(86400000)).toBe('24:00:00');
    expect(formatDuration(Number.NaN)).toBe('0:00:00');
    expect(localStamp('nonsense')).toBe('Unknown');
  });
  it('adds the date only when a run crosses midnight or the time is not today', () => {
    const start = new Date(2026, 11, 24, 23, 0, 0),
      s = session({ startedAt: start.toISOString() }),
      sameDay = start.getTime() + 60000,
      nextDay = start.getTime() + 7200000;
    expect(timeLabel(sameDay, s, sameDay)).toBe(new Date(sameDay).toLocaleTimeString());
    expect(timeLabel(sameDay, s, nextDay)).not.toBe(new Date(sameDay).toLocaleTimeString());
    expect(timeLabel(sameDay, s, nextDay).endsWith(new Date(sameDay).toLocaleTimeString())).toBe(true);
  });
  it('builds a local log window with matching macOS, Windows and Linux commands', () => {
    const t = new Date(2026, 11, 24, 9, 5, 0).getTime();
    const w = logWindow(t);
    expect(w.range).toBe('2026-12-24 09:02:00 to 2026-12-24 09:08:00 (local time)');
    expect(w.commands).toEqual({
      macos: "log show --start '2026-12-24 09:02:00' --end '2026-12-24 09:08:00'",
      windows:
        "Get-WinEvent -FilterHashtable @{LogName='System','Application'; StartTime=[datetime]'2026-12-24 09:02:00'; EndTime=[datetime]'2026-12-24 09:08:00'}",
      linux: "journalctl --since '2026-12-24 09:02:00' --until '2026-12-24 09:08:00'",
    });
    expect(logWindowText(t).split('\n')).toEqual([
      '2026-12-24 09:02:00 to 2026-12-24 09:08:00 (local time)',
      'macOS (Terminal):',
      "log show --start '2026-12-24 09:02:00' --end '2026-12-24 09:08:00'",
      'Windows (PowerShell):',
      "Get-WinEvent -FilterHashtable @{LogName='System','Application'; StartTime=[datetime]'2026-12-24 09:02:00'; EndTime=[datetime]'2026-12-24 09:08:00'}",
      'Linux (terminal):',
      "journalctl --since '2026-12-24 09:02:00' --until '2026-12-24 09:08:00'",
    ]);
  });
  it('guesses a desktop OS hint for help text and falls back to undefined when ambiguous', () => {
    expect(detectHelpOs({ userAgentData: { platform: 'macOS' } })).toBe('macos');
    expect(detectHelpOs({ platform: 'MacIntel' })).toBe('macos');
    expect(detectHelpOs({ userAgentData: { platform: 'Windows' } })).toBe('windows');
    expect(detectHelpOs({ platform: 'Win32' })).toBe('windows');
    expect(detectHelpOs({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe('linux');
    expect(detectHelpOs({ platform: 'Linux armv8l', userAgent: 'Mozilla/5.0 (Android 14; Mobile)' })).toBeUndefined();
    expect(detectHelpOs({ platform: 'iPhone', userAgent: 'CPU iPhone OS 17_0 like Mac OS X' })).toBeUndefined();
    expect(detectHelpOs({ userAgentData: { platform: 'Chrome OS' } })).toBeUndefined();
    expect(detectHelpOs({ platform: 'FreeBSD amd64' })).toBeUndefined();
    expect(detectHelpOs({})).toBeUndefined();
  });
});

describe('configuration wording', () => {
  const config = () => session().config;
  it('words problems in the units of the form field', () => {
    expect(configProblem(config())).toBeUndefined();
    expect(configProblem({ ...config(), durationMs: 0 })).toBe(
      'Custom duration: enter a whole number from 1 to 86400 seconds.',
    );
    const duty = config();
    duty.settings.dutyCycle = 2;
    expect(configProblem(duty)).toBe('CPU duty cycle: enter a whole number from 10 to 100 %.');
    const memory = config();
    memory.settings.memoryMiB = 18;
    expect(configProblem(memory)).toBe('Memory target: enter 16 to 256 MiB, in steps of 4.');
  });
  it('rejects a recipe in the same words', async () => {
    const bad = config();
    bad.settings.dutyCycle = 2;
    await expect(parseRecipe(JSON.stringify(recipe(bad, 'test')))).rejects.toThrow('from 10 to 100 %');
  });
  it('lists only changed recipe fields with form labels', () => {
    const next = config();
    next.intensity = 'high';
    next.settings.dutyCycle = 1;
    expect(recipeChanges(config(), next)).toEqual(['Intensity: Medium → High', 'CPU duty cycle (%): 50 → 100']);
    expect(recipeChanges(config(), config())).toEqual([]);
    expect(errorText(new Error('Nope'))).toBe('Nope');
    expect(errorText('Error: Nope')).toBe('Nope');
  });
});

describe('graphics name', () => {
  const line = (patch: Partial<Session>) =>
    reportText(session({ effectiveEngines: ['gpu'], ...patch }))
      .split('\n')
      .find(l => l.startsWith('Graphics'));
  const prefix = 'Graphics (as named by the browser): ';

  it('reports a full name as given', () => {
    const name = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)';
    expect(line({ graphics: [name] })).toBe(prefix + name);
  });
  it.each(['Apple GPU', 'Mozilla', 'WebKit WebGL', 'Generic Renderer, or similar'])('says %s hides the card', name =>
    expect(graphicsLabel(name)).toBe(`Hidden by the browser (it reports only “${name}”)`),
  );
  it('says a grouped name is shortened', () => {
    expect(graphicsLabel('NVIDIA GeForce GTX 980, or similar')).toBe(
      'NVIDIA GeForce GTX 980, or similar (shortened by the browser to a group of similar cards; the actual card may differ)',
    );
  });
  it('keeps every name a run recorded', () => {
    expect(line({ graphics: ['Card A', ''] })).toBe(`${prefix}Card A; then The browser gave no name`);
  });
  it('says when an older record or a run without the GPU has no name', () => {
    expect(line({})).toBe(`${prefix}Not recorded`);
    expect(line({ schemaVersion: 1 })).toBe(`${prefix}Not recorded`);
    expect(line({ effectiveEngines: ['cpu'] })).toBe(`${prefix}Not recorded (no GPU workload)`);
  });
});
