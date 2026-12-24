import { describe, expect, it } from 'vitest';
import {
  dutySchedule,
  MAX_SLICE_MS,
  memoryDuty,
  patternAt,
  TIMER_CLAMP_MS,
  verifyRange,
  visitIndex,
  nextRandom,
} from '../../src/workers/kernels';
describe('portable memory patterns', () => {
  it('visits every word exactly once in seeded permutation order', () => {
    for (const seed of [1, 2, 0xffffffff]) {
      const visits = Array.from({ length: 1024 }, (_, i) => visitIndex(i, 1024, true, seed));
      expect(new Set(visits).size).toBe(1024);
      expect(Math.max(...visits)).toBe(1023);
    }
  });
  it('detects injected corruption in both access modes', () => {
    const data = new Uint32Array(1024);
    for (let i = 0; i < data.length; i++) data[i] = patternAt(i, 42);
    expect(() => verifyRange(data, 0, data.length, 42, false)).not.toThrow();
    expect(() => verifyRange(data, 0, data.length, 42, true)).not.toThrow();
    data[731] ^= 1;
    expect(() => verifyRange(data, 0, data.length, 42, false)).toThrow('731');
    expect(() => verifyRange(data, 0, data.length, 42, true)).toThrow('731');
  });
  it('uses unsigned deterministic random state', () => {
    expect(nextRandom(42)).toBe(nextRandom(42));
    expect(nextRandom(0xffffffff)).toBeGreaterThan(0);
  });
});
describe('requested duty under timer clamping', () => {
  it.each([1, 0.99, 0.9, 0.75, 0.5, 0.25, 0.1])('schedules duty %s without relying on a sub-clamp timer', duty => {
    const { busyMs, restMs } = dutySchedule(duty);
    // 100% yields without a timer; every other rest is at least the clamp.
    if (duty >= 1) expect(restMs).toBe(0);
    else expect(restMs).toBeGreaterThanOrEqual(TIMER_CLAMP_MS);
    expect(busyMs).toBeLessThanOrEqual(MAX_SLICE_MS);
    const achieved = busyMs / (busyMs + restMs);
    expect(achieved).toBeLessThanOrEqual(duty + 1e-9);
    expect(achieved).toBeGreaterThanOrEqual(Math.min(duty, MAX_SLICE_MS / (MAX_SLICE_MS + TIMER_CLAMP_MS)) - 1e-9);
  });
  it('keeps memory at 50% for Low/Medium and caps it at 75%', () => {
    expect([0.25, 0.5, 0.6, 1].map(memoryDuty)).toEqual([0.5, 0.5, 0.6, 0.75]);
    expect(dutySchedule(memoryDuty(0.5))).toEqual({ busyMs: 8, restMs: 8 });
  });
});
