import { preset, requestedEngines } from '../../src/profiles';
import type { RunConfig } from '../../src/types';

export const config = (profile: RunConfig['profile'] = 'cpu'): RunConfig => ({
  profile,
  presetVersion: 1,
  durationMs: 60000,
  intensity: 'low',
  seed: 10,
  engines: requestedEngines(profile),
  settings: preset('low', 8),
});
