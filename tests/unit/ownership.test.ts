import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunOwnership } from '../../src/ownership';
import { WakeLock } from '../../src/wake-lock';

// Minimal Web Locks with the `ifAvailable` behaviour the app relies on: a held
// name hands the callback `null`, and a lock is held until its callback settles.
class FakeLocks {
  held = new Set<string>();
  queryFails = false;
  request(
    name: string,
    _options: { ifAvailable: boolean },
    callback: (lock: { name: string } | null) => Promise<void>,
  ) {
    if (this.held.has(name)) return Promise.resolve(callback(null));
    this.held.add(name);
    return Promise.resolve(callback({ name })).finally(() => this.held.delete(name));
  }
  async query() {
    if (this.queryFails) throw new Error('denied');
    return { held: [...this.held].map(name => ({ name })) };
  }
}
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
function useNavigator(value: object) {
  vi.stubGlobal('navigator', value);
}
afterEach(() => vi.unstubAllGlobals());

describe('single-tab run ownership', () => {
  let locks: FakeLocks;
  beforeEach(() => {
    locks = new FakeLocks();
    useNavigator({ locks });
  });

  it('lets one tab own the run and refuses a second until the first releases', async () => {
    const first = new RunOwnership(),
      second = new RunOwnership();
    expect(await first.acquire('a')).toBe(true);
    expect(await second.occupied()).toBe(true);
    expect(await second.acquire('b')).toBe(false);
    first.release();
    await flush();
    expect(await second.occupied()).toBe(false);
    expect(await second.acquire('b')).toBe(true);
  });

  it('treats a repeated acquire by the owner as already held', async () => {
    const owner = new RunOwnership();
    expect(await owner.acquire('a')).toBe(true);
    expect(await owner.acquire('a')).toBe(true);
    expect([...locks.held].sort()).toEqual(['stressy-active', 'stressy-session-a']);
  });

  it('gives up the gate when the session lock is already taken', async () => {
    locks.held.add('stressy-session-a');
    const owner = new RunOwnership();
    expect(await owner.acquire('a')).toBe(false);
    await flush();
    expect(locks.held.has('stressy-active')).toBe(false);
  });

  it('reports an unverifiable lock state as an error rather than as free', async () => {
    locks.queryFails = true;
    await expect(new RunOwnership().occupied()).rejects.toThrow('Cannot verify another tab’s ownership');
  });

  it('refuses to claim ownership without Web Locks', async () => {
    useNavigator({});
    const owner = new RunOwnership();
    expect(owner.supported).toBe(false);
    await expect(owner.acquire('a')).rejects.toThrow('Web Locks unavailable');
  });
});

describe('advisory screen wake lock', () => {
  class Sentinel {
    released = false;
    private listeners: (() => void)[] = [];
    addEventListener(_type: 'release', listener: () => void) {
      this.listeners.push(listener);
    }
    async release() {
      if (this.released) return;
      this.released = true;
      for (const listener of this.listeners) listener();
    }
  }
  let statuses: string[], changes: [boolean, boolean][], requests: ((s: Sentinel) => void)[];
  const wakeLock = () =>
    new WakeLock(
      message => statuses.push(message),
      (acquired, lost) => changes.push([acquired, lost]),
    );
  beforeEach(() => {
    statuses = [];
    changes = [];
    requests = [];
    useNavigator({ wakeLock: { request: () => new Promise<Sentinel>(resolve => requests.push(resolve)) } });
  });

  it('reports acquisition and a later system release as a loss', async () => {
    const lock = wakeLock(),
      sentinel = new Sentinel();
    const acquiring = lock.acquire();
    await flush();
    requests[0](sentinel);
    await acquiring;
    expect(changes).toEqual([[true, false]]);
    await sentinel.release();
    expect(changes).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(statuses[statuses.length - 1]).toContain('released');
  });

  it('does not report its own release as a loss', async () => {
    const lock = wakeLock(),
      sentinel = new Sentinel();
    const acquiring = lock.acquire();
    await flush();
    requests[0](sentinel);
    await acquiring;
    lock.release();
    await flush();
    expect(sentinel.released).toBe(true);
    expect(changes).toEqual([
      [true, false],
      [false, false],
    ]);
  });

  it('does not report a loss when it replaces a held lock with a new one', async () => {
    const lock = wakeLock(),
      first = new Sentinel();
    const acquiring = lock.acquire();
    await flush();
    requests[0](first);
    await acquiring;
    const reacquiring = lock.acquire();
    await flush();
    requests[1](new Sentinel());
    await reacquiring;
    expect(first.released).toBe(true);
    expect(changes).toEqual([
      [true, false],
      [true, false],
    ]);
    expect(statuses).not.toContain('Screen wake lock released. Check sleep settings before unattended use.');
  });

  it('corrects the acquired message on release and says nothing when none is held', async () => {
    const lock = wakeLock(),
      sentinel = new Sentinel();
    const release = vi.spyOn(sentinel, 'release');
    lock.release();
    expect(statuses).toEqual([]);
    const acquiring = lock.acquire();
    await flush();
    requests[0](sentinel);
    await acquiring;
    lock.release();
    lock.release();
    expect(release).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual([
      'Screen wake lock acquired; uninterrupted execution is not guaranteed.',
      'Screen wake lock released.',
    ]);
  });

  it('releases a grant that arrives after the session already let go', async () => {
    const lock = wakeLock(),
      late = new Sentinel();
    const acquiring = lock.acquire();
    await flush();
    lock.release();
    requests[0](late);
    await acquiring;
    expect(late.released).toBe(true);
    expect(changes).toEqual([[false, false]]);
  });

  it('explains a refusal or a missing API without claiming the lock', async () => {
    useNavigator({ wakeLock: { request: () => Promise.reject(new Error('NotAllowedError')) } });
    await wakeLock().acquire();
    useNavigator({});
    await wakeLock().acquire();
    expect(statuses).toEqual([
      'Screen wake lock refused. Configure system sleep settings for unattended use.',
      'Wake lock unavailable. Configure system sleep settings for unattended use.',
    ]);
    expect(changes).toEqual([]);
  });
});
