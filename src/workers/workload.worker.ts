import { dutySchedule, memoryDuty, nextRandom, patternAt, verifyRange, visitIndex } from './kernels';
import type { EngineConfig } from '../types';

interface Command {
  type: 'probe' | 'start' | 'pause' | 'stop';
  sessionId: string;
  mode?: 'cpu' | 'memory';
  config?: EngineConfig;
  seed?: number;
}
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Command>) => void) | null;
  postMessage: (data: unknown) => void;
};
let sessionId = '',
  mode: 'cpu' | 'memory' = 'cpu',
  config: EngineConfig;
let active = false,
  timer: ReturnType<typeof setTimeout> | undefined;
let state = 1,
  seed = 1,
  checksum = 0,
  operations = 0,
  busyMs = 0,
  bytesWritten = 0,
  bytesVerified = 0,
  passes = 0;
let blocks: Uint32Array[] = [],
  blockIndex = 0,
  cursor = 0,
  writing = true;
let lastReport = 0,
  generation = 0;
// Zero-rest slices yield through a message; the generation discards a yield
// already queued when pause, stop or restart cleared the schedule.
const yieldChannel = new MessageChannel();
yieldChannel.port1.onmessage = ({ data }) => {
  if (data === generation) tick();
};
function send(type: string, extra = {}): void {
  scope.postMessage({ type, sessionId, ...extra });
}
function clear(): void {
  clearTimeout(timer);
  timer = undefined;
  generation++;
}
function schedule(restMs: number): void {
  if (restMs > 0) timer = setTimeout(tick, restMs);
  else yieldChannel.port2.postMessage(generation);
}
function allocate(): void {
  blocks = [];
  // Four MiB blocks bound allocation spikes, and permit full integer permutations.
  for (let i = 0; i < config.memoryMiB / 4; i++) blocks.push(new Uint32Array(1024 * 1024));
  blockIndex = 0;
  cursor = 0;
  writing = true;
}
function cpuSlice(deadline: number): void {
  do {
    for (let i = 0; i < 2048; i++) {
      state = nextRandom(state);
      checksum = (Math.imul(state, 1664525) ^ checksum) >>> 0;
      checksum ^= Math.floor(Math.sqrt((state & 0xffff) + 1) * 1000);
    }
    operations += 2048;
  } while (performance.now() < deadline);
}
function memorySlice(deadline: number): void {
  do {
    const block = blocks[blockIndex];
    const end = Math.min(cursor + 4096, block.length);
    const blockSeed = (seed + blockIndex + passes) >>> 0;
    const random = config.memoryPattern === 'random';
    if (writing) {
      for (let i = cursor; i < end; i++) {
        const index = visitIndex(i, block.length, random, blockSeed);
        block[index] = patternAt(index, blockSeed);
      }
      bytesWritten += (end - cursor) * 4;
    } else {
      verifyRange(block, cursor, end, blockSeed, random);
      bytesVerified += (end - cursor) * 4;
    }
    cursor = end;
    if (cursor === block.length) {
      cursor = 0;
      if (writing) writing = false;
      else {
        writing = true;
        blockIndex++;
        if (blockIndex === blocks.length) {
          blockIndex = 0;
          passes++;
          if (config.churn && passes % 4 === 0) allocate();
        }
      }
    }
  } while (performance.now() < deadline);
}
function tick(): void {
  if (!active) return;
  try {
    const start = performance.now();
    const plan = dutySchedule(mode === 'cpu' ? config.dutyCycle : memoryDuty(config.dutyCycle));
    if (mode === 'cpu') cpuSlice(start + plan.busyMs);
    else memorySlice(start + plan.busyMs);
    busyMs += performance.now() - start;
    if (performance.now() - lastReport >= 1000) {
      send('activity', {
        counters:
          mode === 'cpu'
            ? { operations, busyMs, checksum: checksum >>> 0 }
            : {
                bytesWritten,
                bytesVerified,
                passes,
                allocatedBytes: blocks.length * 4 * 1024 * 1024,
              },
      });
      lastReport = performance.now();
    }
    schedule(plan.restMs);
  } catch (error) {
    active = false;
    blocks = [];
    send('error', { message: String(error) });
  }
}
scope.onmessage = ({ data }) => {
  if (data.type === 'probe') {
    scope.postMessage({ type: 'ready', sessionId: data.sessionId });
    return;
  }
  if (data.type === 'start') {
    clear();
    active = false;
    blocks = [];
    sessionId = data.sessionId;
    mode = data.mode!;
    config = data.config!;
    seed = data.seed!;
    state = seed;
    checksum = operations = busyMs = bytesWritten = bytesVerified = passes = 0;
    try {
      if (mode === 'memory') allocate();
    } catch (error) {
      send('error', { message: `Allocation failed: ${String(error)}` });
      return;
    }
    lastReport = performance.now();
    active = true;
    send('started');
    tick();
    return;
  }
  if (data.sessionId !== sessionId) return;
  if (data.type === 'pause') {
    active = false;
    clear();
    send('paused');
  }
  if (data.type === 'stop') {
    active = false;
    clear();
    blocks = [];
    send('stopped');
  }
};
