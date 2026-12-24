// Integer patterns are exactly reproducible across CPU architectures. Floating-point
// computation is workload only; its result is not a cross-device diagnostic oracle.
export function nextRandom(state: number): number {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return state >>> 0;
}
export function patternAt(index: number, seed: number): number {
  return (Math.imul(index ^ seed, 0x45d9f3b) ^ (index >>> 7)) >>> 0;
}
export function visitIndex(cursor: number, length: number, random: boolean, seed: number): number {
  // Odd-stride permutations cover every element of power-of-two allocations.
  return random ? (Math.imul(cursor, seed | 1) >>> 0) & (length - 1) : cursor;
}
// Browsers clamp chained timers to at least 4 ms, so an 8 ms slice followed by
// setTimeout(0) runs only about two-thirds of the time. At 100% duty there is no
// rest: the worker yields through a message (restMs 0), which is unclamped and
// does not depend on timer accuracy; virtualised macOS CI stretched a 4 ms rest
// to ~25 ms. Other rests shorter than the clamp lengthen the slice instead,
// bounded by MAX_SLICE_MS for pause latency (about 0.1 s).
export const TIMER_CLAMP_MS = 4;
export const MAX_SLICE_MS = 96;
const SLICE_MS = 8;
export function dutySchedule(dutyCycle: number): { busyMs: number; restMs: number } {
  if (dutyCycle >= 1) return { busyMs: SLICE_MS, restMs: 0 };
  const restMs = SLICE_MS / dutyCycle - SLICE_MS;
  if (restMs >= TIMER_CLAMP_MS) return { busyMs: SLICE_MS, restMs };
  return { busyMs: Math.min(MAX_SLICE_MS, (TIMER_CLAMP_MS * dutyCycle) / (1 - dutyCycle)), restMs: TIMER_CLAMP_MS };
}
// Memory work keeps its original 50% at Low/Medium and follows higher requested
// CPU duty up to 75%. Measured main-thread lag was unchanged up to 100% on an
// M2 Pro; 75% leaves margin for older machines until they are measured.
export const MEMORY_DUTY_LIMITS = [0.5, 0.75] as const;
export function memoryDuty(cpuDutyCycle: number): number {
  return Math.min(MEMORY_DUTY_LIMITS[1], Math.max(MEMORY_DUTY_LIMITS[0], cpuDutyCycle));
}
export function verifyRange(data: Uint32Array, begin: number, end: number, seed: number, random: boolean): void {
  for (let cursor = begin; cursor < end; cursor++) {
    const index = visitIndex(cursor, data.length, random, seed);
    if (data[index] !== patternAt(index, seed))
      throw new Error(`Pattern mismatch at browser-buffer word ${index}. This does not identify a hardware fault.`);
  }
}
