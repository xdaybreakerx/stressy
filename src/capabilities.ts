import { ENGINE_IDS, type Capabilities, type Engine } from './types';
import type { SessionStore } from './persistence';

export async function detectCapabilities(engines: Engine[], storage: SessionStore): Promise<Capabilities> {
  const unavailable = { available: false, reason: 'Not checked.' };
  const result: Capabilities = {
    cpu: unavailable,
    gpu: unavailable,
    memory: unavailable,
    media: unavailable,
    storage: unavailable,
    wakeLock: unavailable,
    offline: unavailable,
  };
  const probes = await Promise.allSettled(engines.map(engine => engine.probe()));
  probes.forEach((probe, index) => {
    result[engines[index].id] =
      probe.status === 'fulfilled' ? probe.value : { available: false, reason: String(probe.reason) };
  });
  for (const id of ENGINE_IDS)
    if (!engines.some(engine => engine.id === id)) result[id] = { available: false, reason: 'Engine not installed.' };
  try {
    await storage.probe();
    result.storage = { available: true, reason: 'IndexedDB write/read verified. Storage may still be evicted.' };
  } catch (error) {
    result.storage = { available: false, reason: String(error) };
  }
  result.wakeLock = {
    available: 'wakeLock' in navigator && isSecureContext,
    reason:
      'wakeLock' in navigator
        ? 'API present; acquisition is checked at Start and may be refused.'
        : 'Prevent sleep in system settings; see the unattended checklist.',
  };
  result.offline = {
    available: 'serviceWorker' in navigator && isSecureContext,
    reason:
      'serviceWorker' in navigator && isSecureContext
        ? 'Offline cache has not yet been verified.'
        : 'Service workers require a secure context.',
  };
  return result;
}
