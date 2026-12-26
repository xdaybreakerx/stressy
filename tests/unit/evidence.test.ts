import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  classifyGap,
  EvidenceSampler,
  raiseAnomaly,
  clearAnomaly,
  EVIDENCE_LIMITS,
  interrupt,
  outcome,
  rateChange,
} from '../../src/evidence';
import { canonical, sha256, fingerprint, recipe, parseRecipe, reportText } from '../../src/recipes';
import { retainedSessions } from '../../src/persistence';
import { preset, requestedEngines } from '../../src/profiles';
import { slowdownNote } from '../../src/session-view';
import type { HistoryRecord, RunConfig, Session } from '../../src/types';
const config: RunConfig = {
  profile: 'cpu',
  presetVersion: 2,
  durationMs: 86400000,
  intensity: 'low',
  seed: 1,
  engines: requestedEngines('cpu'),
  settings: preset('low', 2),
};
function session(): Session {
  return {
    schemaVersion: 2,
    id: 'test',
    startedAt: new Date(0).toISOString(),
    status: 'running',
    observedActiveMs: 0,
    phase: 'Sustained',
    effectiveEngines: ['cpu'],
    engines: { cpu: { counters: { operations: 0 } } },
    logs: [],
    truncatedLogs: 0,
    notes: '',
    checkpoints: [],
    anomalies: [],
    evidence: { samples: [], baselines: {}, warmupSamples: {}, rates: {}, verifyFailures: 0, checkpointCompactions: 0 },
  } as unknown as Session;
}
describe('bounded evidence', () => {
  it('classifies gaps without asserting sleep as a known cause', () => {
    expect(classifyGap(10000, 10000, true)).toBe('page_hidden');
    expect(classifyGap(250, 10000, false)).toBe('suspected_sleep');
    expect(classifyGap(10000, 10000, false)).toBe('main_thread_stall');
    expect(classifyGap(10000, -1000, false)).toBe('unclassified');
  });
  it('debounces, escalates and clears conditions', () => {
    const s = session();
    raiseAnomaly(s, 'engine_stall', 'warning', 'stall', 0, 'cpu');
    raiseAnomaly(s, 'engine_stall', 'critical', 'stall', 50000, 'cpu');
    expect(s.anomalies).toHaveLength(1);
    expect(s.anomalies![0].count).toBe(2);
    expect(s.anomalies![0].severity).toBe('critical');
    expect(clearAnomaly(s, 'engine_stall', 60000, 'cpu')).toBe(true);
    raiseAnomaly(s, 'engine_stall', 'warning', 'new', 61000, 'cpu');
    expect(s.anomalies).toHaveLength(2);
  });
  it('ignores warmup, compares phase-specific medians and detects sustained rate drops', () => {
    const s = session(),
      sampler = new EvidenceSampler();
    sampler.checkpoint(s, 0, true, false);
    for (let t = 10000; t <= 1300000; t += 10000) {
      s.observedActiveMs = t;
      s.engines.cpu.counters.operations += (t < 300000 ? 500 : t < 900000 ? 100 : 50) * 10;
      sampler.checkpoint(s, t, true, false);
    }
    expect(s.evidence!.baselines.Sustained.cpu).toBe(100);
    expect(s.anomalies!.some(a => a.type === 'rate_drop' && a.severity === 'critical')).toBe(true);
    s.phase = 'Other';
    s.observedActiveMs += 10000;
    s.engines.cpu.counters.operations += 1000;
    sampler.checkpoint(s, 1310000, true, false);
    expect(s.evidence!.baselines.Other).toBeUndefined();
  });
  it('bounds a 24-hour series/checkpoints and keeps min/max extrema through compaction', () => {
    const s = session(),
      sampler = new EvidenceSampler();
    sampler.checkpoint(s, 0, true, false);
    for (let t = 10000; t <= 86400000; t += 10000) {
      s.observedActiveMs = t;
      s.engines.cpu.counters.operations += (t === 600000 ? 10000 : 100) * 10;
      sampler.checkpoint(s, t, true, false);
    }
    expect(s.checkpoints!.length).toBe(8641);
    expect(s.evidence!.samples.length).toBeLessThanOrEqual(EVIDENCE_LIMITS.series);
    expect(Math.max(...s.evidence!.samples.map(p => p.max.cpu || 0))).toBe(10000);
    expect(JSON.stringify(s).length).toBeLessThan(10000000);
  });
  // Feeds ten-second points at a rate of `rate(t)` percent of nominal.
  function sampled(rate: (t: number) => number, from: number, to: number, s: Session, sampler: EvidenceSampler) {
    for (let t = from; t <= to; t += 10000) {
      s.observedActiveMs = t;
      s.engines.cpu.counters.operations += rate(t) * 10;
      sampler.checkpoint(s, t, true, false);
    }
  }
  it('records one logged episode for a rate hovering at the warning level and clears it on recovery', () => {
    const s = session(),
      sampler = new EvidenceSampler();
    sampler.checkpoint(s, 0, true, false);
    sampled(() => 100, 10000, 900000, s, sampler);
    // Ten-minute swings between 17% and 23% down: above the clearing level throughout.
    sampled(t => (Math.floor(t / 600000) % 2 ? 77 : 83), 910000, 20000000, s, sampler);
    expect(s.anomalies!.filter(a => a.type === 'rate_drop')).toHaveLength(1);
    expect(s.anomalies![0]).toMatchObject({ engine: 'cpu', phase: 'Sustained', severity: 'warning' });
    expect(s.logs.map(l => l.kind)).toEqual(['rate-drop']);
    sampled(() => 50, 20010000, 21000000, s, sampler);
    expect(s.anomalies).toHaveLength(1);
    expect(s.anomalies![0].severity).toBe('critical');
    expect(s.anomalies![0].detail).toContain('50% below');
    sampled(() => 100, 21010000, 22000000, s, sampler);
    expect(s.anomalies![0].clearedAt).toBeDefined();
    expect(s.logs.map(l => l.kind)).toEqual(['rate-drop', 'rate-drop', 'anomaly-cleared']);
  });
  it('leaves a run of exactly 15 minutes unchecked and forms a baseline only beyond it', () => {
    const s = session(),
      sampler = new EvidenceSampler();
    sampler.checkpoint(s, 0, true, false);
    sampled(() => 100, 10000, 900000, s, sampler);
    expect(s.evidence!.baselines).toEqual({});
    expect(slowdownNote({ ...s, status: 'completed' })).toBe('slowdown check not run (needs over 15 min)');
    sampled(() => 100, 910000, 910000, s, sampler);
    expect(s.evidence!.baselines.Sustained.cpu).toBe(100);
    expect(slowdownNote({ ...s, status: 'completed' })).toBe('');
  });
  it('evicts the oldest warning before any critical anomaly and counts evictions', () => {
    const s = session();
    raiseAnomaly(s, 'context_lost', 'critical', 'lost', 0, 'gpu');
    for (let i = 1; i <= EVIDENCE_LIMITS.anomalies + 10; i++)
      raiseAnomaly(s, 'page_hidden', 'warning', String(i), i * 100000);
    expect(s.anomalies).toHaveLength(EVIDENCE_LIMITS.anomalies);
    expect(s.anomalies![0].type).toBe('context_lost');
    expect(s.anomalies![1].detail).toBe('12');
    expect(s.evidence!.anomalyEvictions).toBe(11);
  });
  it('gives anomalies raised together at the cap distinct ids', () => {
    const s = session();
    for (let i = 0; i < EVIDENCE_LIMITS.anomalies; i++) raiseAnomaly(s, 'gap', 'warning', '', i * 100000);
    raiseAnomaly(s, 'rate_drop', 'warning', '', 1e9, 'cpu');
    raiseAnomaly(s, 'rate_drop', 'warning', '', 1e9, 'memory');
    expect(new Set(s.anomalies!.map(a => a.id)).size).toBe(EVIDENCE_LIMITS.anomalies);
  });
  it('omits a rate rather than recording noise from a short window', () => {
    const s = session(),
      sampler = new EvidenceSampler();
    sampler.checkpoint(s, 0, true, false);
    s.observedActiveMs = 800;
    sampler.checkpoint(s, 800, true, false);
    expect(s.checkpoints![1].rates).toEqual({});
  });
  it('retains newest twenty plus annotated older sessions', () => {
    const records = Array.from({ length: 25 }, (_, i) => ({
      ...session(),
      id: String(i),
      status: 'completed' as const,
      startedAt: new Date(i * 1000).toISOString(),
    }));
    records[0].notes = 'Keep this';
    records[1].observation = { tag: 'inconclusive', setAt: 1 };
    const kept = retainedSessions(records);
    expect(kept).toHaveLength(22);
    expect(kept.some(s => s.id === '0')).toBe(true);
    expect(kept.some(s => s.id === '2')).toBe(false);
  });
});
describe('recorded outcomes', () => {
  // What list() returns: the record without its separately stored points and anomalies.
  function row(patch: Partial<Session>): HistoryRecord {
    const { checkpoints: _points, anomalies: _anomalies, ...record } = { ...session(), ...patch } as Session;
    return record;
  }
  it('uses the stored outcome of a history row, which carries no anomalies', () => {
    expect(outcome(row({ status: 'completed', outcome: 'completed_with_anomalies' }))).toBe('Completed with anomalies');
    expect(outcome(row({ status: 'completed', outcome: 'completed_clean' }))).toBe('Completed, no anomalies');
    expect(outcome(row({ status: 'stopped', outcome: 'stopped_early' }))).toBe('Stopped early');
    expect(outcome(row({ status: 'failed' }))).toBe('Initialisation failed');
  });
  it('does not claim a clean completion when neither an outcome nor anomalies were recorded', () => {
    expect(outcome(row({ status: 'completed' }))).toBe('Completed, anomaly evidence unavailable');
  });
  it('fails type-checking when a history row is used as a full session', () => {
    // @ts-expect-error A row has no points to compare.
    expect(rateChange(row({}), 'cpu')).toBe('Insufficient observed time');
  });
  it('interrupts only unfinished records, ending them at the last heartbeat', () => {
    const s = { ...session(), lastHeartbeatAt: 5000, wallDurationMs: 5000 };
    expect(interrupt(s, 9000)).toBe(true);
    expect(s).toMatchObject({
      status: 'interrupted',
      outcome: 'interrupted',
      endReason: 'no_clean_shutdown',
      endedAt: new Date(5000).toISOString(),
      wallDurationMs: 5000,
    });
    expect(interrupt(s, 10000)).toBe(false);
    expect(s.logs).toHaveLength(1);
  });
});
describe('recipes and fingerprints', () => {
  it('matches SHA-256 standard vectors including unicode and multi-block input', () => {
    for (const raw of ['', 'abc', 'stressy 🐈', 'abc'.repeat(100)])
      expect(sha256(raw)).toBe(createHash('sha256').update(raw).digest('hex'));
  });
  it('canonicalises keys and round-trips validated private-data-free recipes', async () => {
    expect(canonical({ b: 2, a: { d: 4, c: 3 } })).toBe(canonical({ a: { c: 3, d: 4 }, b: 2 }));
    const exported = recipe(config, '0.1.0');
    const parsed = await parseRecipe(JSON.stringify(exported));
    expect(parsed.config).toEqual(config);
    await expect(parseRecipe(JSON.stringify({ ...exported, notes: 'private' }))).rejects.toThrow('private');
    await expect(parseRecipe(JSON.stringify({ schema: 'wrong' }))).rejects.toThrow('schema');
    const bad = { ...config, settings: { ...config.settings, memoryMiB: 1024 } };
    await expect(parseRecipe(JSON.stringify(recipe(bad, '0.1.0')))).rejects.toThrow('Memory');
  });
  it('fingerprints the resolved configuration with a stable hash', () => {
    const { configHash, ...fields } = fingerprint(config, '0.1.0');
    expect(fields).toMatchObject({ appVersion: '0.1.0', resolved: config.settings, seed: config.seed });
    expect(configHash).toBe(createHash('sha256').update(canonical(fields)).digest('hex').slice(0, 12));
    expect(fingerprint({ ...config, seed: config.seed + 1 }, '0.1.0').configHash).not.toBe(configHash);
  });
  it('opens recipes from preset versions 1 to 3 and keeps their recorded settings', async () => {
    const legacyConfigs: RunConfig[] = [
      { ...config, presetVersion: 1, intensity: 'high', settings: preset('high', 8) },
      {
        ...config,
        presetVersion: 2,
        intensity: 'extra-high',
        settings: { ...preset('extra-high', 8), workers: 8 },
      },
      {
        ...config,
        presetVersion: 3,
        intensity: 'extra-high',
        settings: { ...preset('extra-high', 16), workers: 16 },
      },
    ];
    for (const legacy of legacyConfigs) {
      const parsed = await parseRecipe(JSON.stringify(recipe(legacy, '0.2.0')));
      expect(parsed.config).toEqual(legacy);
    }
  });
});

describe('bounded reports', () => {
  it.each([
    ['development', 'Development server'],
    ['production', 'Production build'],
    ['unknown', 'Unknown'],
    [undefined, 'Unknown'],
  ] as const)('reports %s serving mode without inferring it from other evidence', (mode, label) => {
    const s = {
      ...session(),
      config,
      appVersion: 'test',
      buildId: 'recorded-build',
      wallDurationMs: 0,
      gaps: [],
      environment: {
        servingMode: mode,
        userAgent: 'Unreliable browser identity',
        logicalProcessorHint: 1,
        os: 'unknown',
        architecture: 'unknown',
      },
    } as Session;
    const before = JSON.stringify(s);
    const report = reportText(s);
    expect(report).toContain(`build recorded-build; serving mode ${label}`);
    expect(JSON.stringify(s)).toBe(before);
  });
  it('reports CPU duty as a whole percent', () => {
    const s = {
      ...session(),
      config: { ...config, settings: { ...config.settings, dutyCycle: 0.55 } },
      wallDurationMs: 0,
      gaps: [],
    } as Session;
    expect(reportText(s)).toContain(' 55% duty,');
  });
  it('uses recorded outcomes and rates and keeps the report bounded despite long notes', () => {
    const s = {
      ...session(),
      config,
      appVersion: 'test',
      wallDurationMs: 2000,
      lastHeartbeatAt: 1000,
      endedAt: new Date(1000).toISOString(),
      gaps: [],
      notes: 'word '.repeat(800),
      marks: [],
      checklistAck: ['power'],
      observation: { tag: 'reproduced' as const, setAt: 2000 },
      environment: {
        userAgent: 'unknown',
        logicalProcessorHint: 1,
        os: 'unknown' as const,
        architecture: 'unknown' as const,
      },
      simulation: true,
    };
    const report = reportText(s as Session);
    expect(report).toContain('SIMULATED');
    expect(report).toContain('Verification failures: 0');
    expect(report).toContain('reproduced');
    expect(report).toContain('Insufficient observed time');
    expect(report).toContain('physical');
    expect(report.length).toBeLessThan(3000);
  });
  it.each([
    [1, 'high', 8],
    [3, 'extra-high', 16],
  ] as const)(
    'reports preset version %i sessions with their recorded worker count',
    (presetVersion, intensity, workers) => {
      const legacyConfig: RunConfig = {
        ...config,
        presetVersion,
        intensity,
        settings: { ...preset(intensity, 8), workers },
      };
      const s = {
        ...session(),
        config: legacyConfig,
        appVersion: '0.2.0',
        buildId: 'legacy-build',
        wallDurationMs: 2000,
        gaps: [],
        environment: {
          userAgent: 'unknown',
          logicalProcessorHint: 8,
          os: 'unknown',
          architecture: 'unknown',
        },
      } as Session;
      const text = reportText(s);
      expect(text).toContain(`Protocol: cpu, ${intensity},`);
      expect(text).toContain(`Resolved: ${workers} workers,`);
    },
  );
});

describe('phase and recovery comparisons', () => {
  it('retains phase-normalised extrema when compacting a mixed-phase series', () => {
    const s = session(),
      sampler = new EvidenceSampler();
    s.evidence!.baselines = { Sustained: { cpu: 100 }, Other: { cpu: 200 } };
    s.evidence!.samples = Array.from({ length: 1440 }, (_, i) => ({
      from: i * 10000,
      to: (i + 1) * 10000,
      phase: i % 2 ? 'Other' : 'Sustained',
      rates: { cpu: i % 2 ? 200 : 100 },
      min: { cpu: i % 2 ? 200 : 100 },
      max: { cpu: i % 2 ? 200 : 100 },
    }));
    sampler.checkpoint(s, 0, true, false);
    s.observedActiveMs = 10000;
    s.engines.cpu.counters.operations = 1000;
    sampler.checkpoint(s, 10000, true, false);
    expect(s.evidence!.samples[0].max.cpu).toBe(200);
    expect(s.evidence!.samples[0].percentMax?.cpu).toBe(100);
    expect(s.evidence!.samples[0].percentMin?.cpu).toBe(100);
  });
  it('compares the two halves of the final thirty minutes for recovered runs', () => {
    const s = session();
    s.observedActiveMs = 10800000;
    s.checkpoints = [
      { activeMs: 100000, rates: { cpu: 100 } },
      { activeMs: 9200000, rates: { cpu: 400 } },
      { activeMs: 10300000, rates: { cpu: 200 } },
    ] as Session['checkpoints'];
    expect(rateChange(s, 'cpu', 900000)).toContain('-50.0%');
  });
});
