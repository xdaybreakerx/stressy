import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareOffline } from '../../src/offline';

class FakePort {
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  private peer?: FakePort;
  connect(peer: FakePort) {
    this.peer = peer;
  }
  postMessage(data: unknown) {
    if (this.closed || this.peer?.closed) return;
    this.peer?.onmessage?.({ data });
  }
  close() {
    this.closed = true;
  }
}

class FakeMessageChannel {
  static instances: FakeMessageChannel[] = [];
  port1 = new FakePort();
  port2 = new FakePort();
  constructor() {
    this.port1.connect(this.port2);
    this.port2.connect(this.port1);
    FakeMessageChannel.instances.push(this);
  }
}

function setupBrowser(options: {
  ready?: Promise<{ active: { postMessage: ReturnType<typeof vi.fn> } | null }>;
  postMessage?: (message: unknown, transfer: FakePort[]) => void;
}) {
  const postMessage = vi.fn(options.postMessage ?? (() => {}));
  const registration = { active: { postMessage } };
  const register = vi.fn(async () => registration);
  const ready = options.ready ?? Promise.resolve(registration);
  vi.stubEnv('PROD', true);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('MessageChannel', FakeMessageChannel);
  vi.stubGlobal('navigator', { serviceWorker: { register, ready } });
  return { register, postMessage };
}

describe('offline readiness', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeMessageChannel.instances = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('verifies a matching build and clears timers and port1 on success', async () => {
    const { register, postMessage } = setupBrowser({
      postMessage: (_message, [port]) => queueMicrotask(() => port.postMessage({ ready: true, buildId: 'test-build' })),
    });
    const message = await prepareOffline();
    expect(message).toBe('Offline assets verified for this build. Browser storage can still be cleared or evicted.');
    expect(register).toHaveBeenCalledWith('/sw.js');
    expect(postMessage).toHaveBeenCalledWith({ type: 'verify' }, [FakeMessageChannel.instances[0].port2]);
    expect(FakeMessageChannel.instances[0].port1.closed).toBe(true);
    expect(FakeMessageChannel.instances[0].port1.onmessage).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects when the worker reports an incomplete or mismatched build and leaves no open resources', async () => {
    setupBrowser({
      postMessage: (_message, [port]) =>
        queueMicrotask(() => port.postMessage({ ready: true, buildId: 'other-build' })),
    });
    await expect(prepareOffline()).rejects.toThrow(
      'This build is not fully cached. Close other tabs and reload before offline use.',
    );
    expect(FakeMessageChannel.instances[0].port1.closed).toBe(true);
    expect(FakeMessageChannel.instances[0].port1.onmessage).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out service worker installation after 20 seconds without leaving pending timers', async () => {
    setupBrowser({ ready: new Promise(() => {}) });
    const pending = prepareOffline();
    const outcome = expect(pending).rejects.toThrow('Offline cache installation timed out.');
    await vi.advanceTimersByTimeAsync(20000);
    await outcome;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the installation timeout if serviceWorker.ready rejects early', async () => {
    setupBrowser({ ready: Promise.reject(new Error('Registration failed')) });
    await expect(prepareOffline()).rejects.toThrow('Registration failed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes port1 and clears handlers when verification times out after 5 seconds', async () => {
    setupBrowser({});
    const pending = prepareOffline();
    const outcome = expect(pending).rejects.toThrow('Offline cache verification timed out.');
    await vi.advanceTimersByTimeAsync(5000);
    await outcome;
    const channel = FakeMessageChannel.instances[0];
    expect(channel.port1.closed).toBe(true);
    expect(channel.port1.onmessage).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the timeout and closes both ports when postMessage throws synchronously', async () => {
    setupBrowser({
      postMessage: () => {
        throw new Error('postMessage failed');
      },
    });
    await expect(prepareOffline()).rejects.toThrow('postMessage failed');
    const channel = FakeMessageChannel.instances[0];
    expect(channel.port1.closed).toBe(true);
    expect(channel.port1.onmessage).toBeNull();
    expect(channel.port2.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
