import { ENGINE_IDS, type EngineConfig, type EngineId, type Intensity, type ProfileId, type RunConfig } from './types';

// UI input limits and execution validation share these bounds (duty is shown as percent).
export const INPUT_BOUNDS = {
  seconds: [1, 86400, 1],
  workers: [1, 32, 1],
  duty: [10, 100, 1],
  resolution: [128, 2048, 1],
  complexity: [1, 128, 1],
  passes: [1, 4, 1],
  memory: [16, 256, 4],
  streams: [1, 4, 1],
  seed: [1, 4294967295, 1],
} as const;
// Version 3 doubled the Extra high worker hint up to 16 because Safari reports
// only 4 or 8 processors. Version 4 keeps that behaviour up to 16 and scales
// Extra high to one worker per hinted thread above 16, up to the hard limit.
export const PRESET_VERSION = 4;
export const PROFILE_LABELS: Record<ProfileId, string> = {
  combined: 'Combined stress',
  compute: 'CPU + GPU stress',
  dynamic: 'Dynamic stress',
  cpu: 'CPU stress',
  gpu: 'GPU stress',
  memory: 'Memory stress',
  media: 'Media stress',
  endurance: 'Endurance',
};
export function preset(intensity: Intensity, concurrency: number): EngineConfig {
  const hint = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 2;
  if (intensity === 'extra-high')
    return {
      ...preset('high', concurrency),
      workers: hint <= 16 ? Math.min(hint * 2, 16) : Math.min(hint, INPUT_BOUNDS.workers[1]),
      resolution: 2048,
      complexity: 128,
      passes: 4,
      memoryMiB: 256,
      streams: 4,
    };
  return {
    workers: intensity === 'low' ? 1 : Math.min(hint, intensity === 'medium' ? 4 : 8),
    dutyCycle: intensity === 'low' ? 0.25 : intensity === 'medium' ? 0.5 : 1,
    resolution: intensity === 'low' ? 512 : intensity === 'medium' ? 768 : 1024,
    complexity: intensity === 'low' ? 16 : intensity === 'medium' ? 48 : 96,
    passes: intensity === 'high' ? 3 : 1,
    memoryMiB: intensity === 'low' ? 32 : intensity === 'medium' ? 64 : 128,
    memoryPattern: 'sequential',
    churn: false,
    streams: intensity === 'high' ? 2 : 1,
  };
}
export function requestedEngines(profile: ProfileId): EngineId[] {
  if (profile === 'compute') return ['cpu', 'gpu'];
  return ENGINE_IDS.includes(profile as EngineId) ? [profile as EngineId] : [...ENGINE_IDS];
}
export function validateConfig(config: RunConfig): void {
  const bounds = (value: number, min: number, max: number, name: string, integer = false) => {
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      throw new Error(`${name} must be ${integer ? 'an integer ' : ''}between ${min} and ${max}.`);
    }
  };
  const intensities = config.presetVersion === 1 ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'extra-high'];
  if (
    !Object.keys(PROFILE_LABELS).includes(config.profile) ||
    !intensities.includes(config.intensity) ||
    ![1, 2, 3, 4].includes(config.presetVersion)
  )
    throw new Error('Unknown preset.');
  if (JSON.stringify(config.engines) !== JSON.stringify(requestedEngines(config.profile)))
    throw new Error('Engine selection does not match the profile.');
  bounds(config.durationMs, INPUT_BOUNDS.seconds[0] * 1000, INPUT_BOUNDS.seconds[1] * 1000, 'Duration');
  bounds(config.seed, INPUT_BOUNDS.seed[0], INPUT_BOUNDS.seed[1], 'Seed', true);
  const s = config.settings;
  bounds(s.workers, INPUT_BOUNDS.workers[0], INPUT_BOUNDS.workers[1], 'CPU workers', true);
  bounds(s.dutyCycle, INPUT_BOUNDS.duty[0] / 100, INPUT_BOUNDS.duty[1] / 100, 'CPU duty cycle');
  bounds(s.resolution, INPUT_BOUNDS.resolution[0], INPUT_BOUNDS.resolution[1], 'GPU resolution', true);
  bounds(s.complexity, INPUT_BOUNDS.complexity[0], INPUT_BOUNDS.complexity[1], 'Shader complexity', true);
  bounds(s.passes, INPUT_BOUNDS.passes[0], INPUT_BOUNDS.passes[1], 'GPU passes', true);
  bounds(s.memoryMiB, INPUT_BOUNDS.memory[0], INPUT_BOUNDS.memory[1], 'Memory MiB', true);
  if (s.memoryMiB % INPUT_BOUNDS.memory[2] !== 0) throw new Error('Memory target must be a multiple of four MiB.');
  bounds(s.streams, INPUT_BOUNDS.streams[0], INPUT_BOUNDS.streams[1], 'Media streams', true);
  if (!['sequential', 'random'].includes(s.memoryPattern) || typeof s.churn !== 'boolean')
    throw new Error('Invalid memory configuration.');
}
export function phaseFor(config: RunConfig, activeMs: number): { name: string; config: EngineConfig } {
  if (config.profile !== 'dynamic' && config.profile !== 'endurance')
    return { name: 'Sustained', config: { ...config.settings } };
  const index = Math.floor(activeMs / 60_000) % 3;
  const settings = { ...config.settings };
  if (index === 0) settings.passes = 1;
  if (index === 1) settings.dutyCycle = Math.min(settings.dutyCycle, 0.25);
  if (index === 2) settings.churn = true;
  return { name: ['CPU emphasis', 'GPU emphasis', 'Memory burst'][index], config: settings };
}
