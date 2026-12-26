import { describe, expect, it } from 'vitest';
import { type RunConfig } from '../../src/types';
import { INPUT_BOUNDS, preset, requestedEngines, validateConfig, PRESET_VERSION } from '../../src/profiles';
import { config } from './run-config';

describe('configuration safety', () => {
  it('adds Extra high within existing ceilings while preserving versions 1 to 3 compatibility', () => {
    expect(PRESET_VERSION).toBe(4);
    const high = preset('high', 128),
      extra = preset('extra-high', 128);
    expect(extra.workers).toBe(INPUT_BOUNDS.workers[1]);
    for (const key of ['resolution', 'complexity', 'passes', 'memoryMiB', 'streams'] as const)
      expect(extra[key]).toBeGreaterThan(high[key]);
    expect(extra.dutyCycle).toBe(high.dutyCycle);
    for (const intensity of ['low', 'medium', 'high', 'extra-high'] as const) {
      const run: RunConfig = {
        ...config('combined'),
        presetVersion: PRESET_VERSION,
        intensity,
        settings: preset(intensity, 128),
      };
      expect(() => validateConfig(run)).not.toThrow();
      for (const version of [1, 2, 3] as const) {
        const legacy = () => validateConfig({ ...run, presetVersion: version });
        if (version === 1 && intensity === 'extra-high') expect(legacy).toThrow('Unknown preset');
        else expect(legacy).not.toThrow();
      }
    }
    const run: RunConfig = { ...config(), presetVersion: PRESET_VERSION, intensity: 'extra-high', settings: extra };
    expect(() => validateConfig({ ...run, presetVersion: 5 as RunConfig['presetVersion'] })).toThrow('Unknown preset');
    expect(() => validateConfig({ ...run, settings: { ...extra, workers: 33 } })).toThrow('CPU workers');
    expect(() => validateConfig({ ...run, settings: { ...extra, resolution: 2049 } })).toThrow('GPU resolution');
    expect(() => validateConfig({ ...run, settings: { ...extra, memoryMiB: 260 } })).toThrow('Memory');
  });
  it('keeps Extra high identical for hints 1 to 16 and scales above 16 up to the 32-worker limit', () => {
    const baseExtraHigh = {
      dutyCycle: 1,
      resolution: 2048,
      complexity: 128,
      passes: 4,
      memoryMiB: 256,
      memoryPattern: 'sequential' as const,
      churn: false,
      streams: 4,
    };
    for (let hint = 1; hint <= 16; hint++) {
      expect(preset('extra-high', hint)).toEqual({
        ...baseExtraHigh,
        workers: Math.min(hint * 2, 16),
      });
    }
    expect(preset('extra-high', NaN)).toEqual({ ...baseExtraHigh, workers: 4 });
    expect(preset('extra-high', 0)).toEqual({ ...baseExtraHigh, workers: 4 });
    expect(preset('extra-high', 8.9)).toEqual({ ...baseExtraHigh, workers: 16 });
    expect(preset('extra-high', 16.9)).toEqual({ ...baseExtraHigh, workers: 16 });
    expect(preset('extra-high', 17)).toEqual({ ...baseExtraHigh, workers: 17 });
    expect(preset('extra-high', 24)).toEqual({ ...baseExtraHigh, workers: 24 });
    expect(preset('extra-high', 24.9)).toEqual({ ...baseExtraHigh, workers: 24 });
    expect(preset('extra-high', 32)).toEqual({ ...baseExtraHigh, workers: 32 });
    expect(preset('extra-high', 33)).toEqual({ ...baseExtraHigh, workers: 32 });
    expect(preset('extra-high', 64)).toEqual({ ...baseExtraHigh, workers: 32 });
    expect(preset('low', 128)).toEqual({
      workers: 1,
      dutyCycle: 0.25,
      resolution: 512,
      complexity: 16,
      passes: 1,
      memoryMiB: 32,
      memoryPattern: 'sequential',
      churn: false,
      streams: 1,
    });
    expect(preset('medium', 128)).toEqual({
      workers: 4,
      dutyCycle: 0.5,
      resolution: 768,
      complexity: 48,
      passes: 1,
      memoryMiB: 64,
      memoryPattern: 'sequential',
      churn: false,
      streams: 1,
    });
    expect(preset('high', 128)).toEqual({
      workers: 8,
      dutyCycle: 1,
      resolution: 1024,
      complexity: 96,
      passes: 3,
      memoryMiB: 128,
      memoryPattern: 'sequential',
      churn: false,
      streams: 2,
    });
  });
  it('provides a CPU/GPU-only profile for isolated proof-of-concept trials', () => {
    expect(requestedEngines('compute')).toEqual(['cpu', 'gpu']);
    expect(() => validateConfig(config('compute'))).not.toThrow();
  });
  it('rejects a profile name that is only inherited from Object', () => {
    const profile = 'constructor' as RunConfig['profile'];
    expect(() => validateConfig({ ...config(), profile, engines: requestedEngines(profile) })).toThrow(
      'Unknown preset',
    );
  });
  it('rejects unsafe allocations and non-finite duration', () => {
    expect(() => validateConfig({ ...config(), durationMs: NaN })).toThrow('Duration');
    const run = config();
    run.settings.memoryMiB = 1024;
    expect(() => validateConfig(run)).toThrow('Memory');
    run.settings.memoryMiB = 17;
    expect(() => validateConfig(run)).toThrow('multiple');
  });
  it('uses a bounded scheduling hint without requiring architecture information', () => {
    expect(preset('medium', NaN).workers).toBe(2);
    expect(preset('low', 1).workers).toBe(1);
  });
});
