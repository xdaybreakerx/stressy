import { afterEach, describe, expect, it, vi } from 'vitest';
import { WakeLock } from '../../src/wake-lock';

afterEach(() => vi.unstubAllGlobals());

describe('wake lock status', () => {
  it('corrects the acquired message on release and says nothing when none is held', async () => {
    const release = vi.fn(async () => {});
    vi.stubGlobal('navigator', { wakeLock: { request: async () => ({ release, addEventListener() {} }) } });
    const messages: string[] = [],
      lock = new WakeLock(message => messages.push(message));
    lock.release();
    expect(messages).toEqual([]);
    await lock.acquire();
    lock.release();
    lock.release();
    expect(messages).toEqual([
      'Screen wake lock acquired; uninterrupted execution is not guaranteed.',
      'Screen wake lock released.',
    ]);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
