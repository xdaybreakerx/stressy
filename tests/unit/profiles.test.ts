import { describe, expect, it } from 'vitest';
import { type RunConfig } from '../../src/types';
import { preset, requestedEngines, validateConfig, PRESET_VERSION } from '../../src/profiles';

const config = (profile: RunConfig['profile'] = 'cpu'): RunConfig => ({
  profile,
  presetVersion: 1,
  durationMs: 60000,
  intensity: 'low',
  seed: 10,
  engines: requestedEngines(profile),
  settings: preset('low', 8),
});
describe('configuration safety', () => {
  it('adds Extra high within existing ceilings while preserving version 1 compatibility', () => {
    const high = preset('high', 128),
      extra = preset('extra-high', 128);
    expect(extra.workers).toBe(16);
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
      const legacy = () => validateConfig({ ...run, presetVersion: 1 });
      if (intensity === 'extra-high') expect(legacy).toThrow('Unknown preset');
      else expect(legacy).not.toThrow();
    }
    const run: RunConfig = { ...config(), presetVersion: PRESET_VERSION, intensity: 'extra-high', settings: extra };
    expect(() => validateConfig({ ...run, settings: { ...extra, resolution: 2049 } })).toThrow('GPU resolution');
    expect(() => validateConfig({ ...run, settings: { ...extra, memoryMiB: 260 } })).toThrow('Memory');
  });
  it('bounds Extra high worker hints and keeps existing preset values reproducible', () => {
    expect(preset('extra-high', NaN).workers).toBe(4);
    expect(preset('extra-high', 1).workers).toBe(2);
    expect(preset('extra-high', 4).workers).toBe(8);
    expect(preset('extra-high', 8.9).workers).toBe(16);
    expect(preset('extra-high', 12).workers).toBe(16);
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
  it('rejects unsafe allocations and non-finite duration', () => {
    expect(() => validateConfig({ ...config(), durationMs: NaN })).toThrow('Duration');
    const run = config();
    run.settings.memoryMiB = 1024;
    expect(() => validateConfig(run)).toThrow('Memory');
    run.settings.memoryMiB = 17;
    expect(() => validateConfig(run)).toThrow('multiple');
  });
  it('uses a bounded scheduling hint without requiring architecture information', () => {
    expect(preset('high', 128).workers).toBe(8);
    expect(preset('medium', NaN).workers).toBe(2);
    expect(preset('low', 1).workers).toBe(1);
  });
});
