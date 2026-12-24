import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediaEngine } from '../../src/engines/media';
import { preset } from '../../src/profiles';
import type { EngineEvent } from '../../src/types';

// Only the browser's media/DOM boundary is replaced; exercise the real engine's
// lifecycle, event delivery and asynchronous playback failures.
class Video {
  muted = false;
  loop = false;
  paused = true;
  ended = false;
  seeking = false;
  readyState = 4;
  networkState = 1;
  duration = 6;
  currentTime = 0;
  frames = 0;
  onended: (() => void) | null = null;
  onseeked: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn((): Promise<void> => {
    this.paused = false;
    this.ended = false;
    return Promise.resolve();
  });
  pause() {
    this.paused = true;
  }
  getVideoPlaybackQuality() {
    return { totalVideoFrames: this.frames };
  }
  setAttribute() {}
  removeAttribute() {}
  load() {}
  remove() {}
  finish() {
    this.currentTime = 6;
    this.ended = true;
    this.paused = true;
    this.onended?.();
  }
  seeked() {
    this.seeking = false;
    this.ended = false;
    this.onseeked?.();
  }
}

describe('media repetition lifecycle', () => {
  let videos: Video[], engine: MediaEngine, events: EngineEvent[];
  beforeEach(() => {
    vi.useFakeTimers();
    videos = [];
    events = [];
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'video') return { append() {}, className: '' };
        const video = new Video();
        videos.push(video);
        return video;
      },
    });
    engine = new MediaEngine({ dataset: {}, replaceChildren() {} } as unknown as HTMLElement);
    engine.onEvent(event => events.push(event));
  });
  afterEach(() => {
    engine.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const start = () => engine.start('session', { ...preset('low', 1), streams: 4 });

  it('replays every stream at its natural end on the same element without resetting frame totals', async () => {
    await start();
    for (let loop = 1; loop <= 35; loop++) {
      for (const video of videos) {
        video.frames = loop * 180;
        video.finish();
        video.seeked();
        video.currentTime = 0.5;
      }
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(videos).toHaveLength(4);
    for (const video of videos) {
      expect(video.loop).toBe(false);
      expect(video.play).toHaveBeenCalledTimes(36);
    }
    expect(events[events.length - 1]?.counters?.stream1Loops).toBe(35);
    expect(events[events.length - 1]?.counters?.decodedFrames).toBe(35 * 180 * 4);
    expect(events[events.length - 1]?.progressAgeMs).toBe(0);
  });

  it('does not treat rewind attempts as progress when the clock and frames stay frozen at zero', async () => {
    await start();
    for (const video of videos) video.frames = 6121;
    await vi.advanceTimersByTimeAsync(1000);
    for (const video of videos) {
      video.ended = true;
      video.onended?.();
      video.seeked();
    }
    await vi.advanceTimersByTimeAsync(6000);
    expect(events[events.length - 1]?.progressAgeMs).toBe(6000);
    expect(events[events.length - 1]?.counters?.stream1Time).toBe(0);
    expect(videos[0].play).toHaveBeenCalledTimes(2); // No stall-triggered retries.
  });

  it('ignores queued end events while paused and resumes only on request', async () => {
    await start();
    engine.pause();
    videos[0].finish();
    videos[0].seeked();
    await vi.advanceTimersByTimeAsync(10000);
    expect(videos[0].play).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    await engine.resume();
    expect(videos[0].play).toHaveBeenCalledTimes(2);
    expect(videos[0].paused).toBe(false);
  });

  it('ignores a retired element end event after a new session starts', async () => {
    await start();
    const retired = videos[0],
      ended = retired.onended!;
    await engine.stop();
    await engine.start('next', preset('low', 1));
    retired.ended = true;
    ended();
    expect(retired.play).toHaveBeenCalledTimes(1);
    expect(retired.onended).toBeNull();
    expect(videos[4].play).toHaveBeenCalledTimes(1);
  });

  it('reports a normal-repeat playback rejection for the affected stream', async () => {
    await start();
    videos[2].play.mockRejectedValueOnce(new Error('Playback refused'));
    videos[2].finish();
    videos[2].seeked();
    await Promise.resolve();
    expect(events).toContainEqual(
      expect.objectContaining({
        sessionId: 'session',
        kind: 'error',
        message: 'Local media repeat failed for stream 3: Error: Playback refused',
      }),
    );
  });

  it.each(['pause', 'stop'])('ignores a repeat promise rejected after %s', async action => {
    await start();
    let reject!: (error: Error) => void;
    videos[0].play.mockImplementationOnce(
      () =>
        new Promise((_, failed) => {
          reject = failed;
        }),
    );
    videos[0].finish();
    videos[0].seeked();
    if (action === 'stop') await engine.stop();
    else engine.pause();
    reject(new Error('Cancelled playback'));
    await Promise.resolve();
    expect(events).toEqual([]);
    expect(videos[0].paused).toBe(true);
  });

  it('waits for rewind completion and ignores it after pause, even after explicit resume', async () => {
    await start();
    videos[0].finish();
    expect(videos[0].play).toHaveBeenCalledTimes(1);
    expect(videos[0].currentTime).toBe(0);
    expect(videos[0].paused).toBe(true);
    engine.pause();
    await engine.resume();
    videos[0].seeked();
    expect(videos[0].play).toHaveBeenCalledTimes(2); // Only the explicit resume.
  });

  it('cancels pending startup on pause instead of starting an activity timer afterwards', async () => {
    let resolve!: () => void;
    // Pause after all gesture-initiated plays, before their promises settle.
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'video') return { append() {} };
        const video = new Video();
        video.play.mockImplementation(
          () =>
            new Promise(done => {
              resolve = done;
            }),
        );
        videos.push(video);
        return video;
      },
    });
    const pending = engine.start('session', preset('low', 1));
    const cancelled = expect(pending).rejects.toThrow('Media startup was cancelled');
    engine.pause();
    resolve();
    await cancelled;
    await vi.advanceTimersByTimeAsync(10000);
    expect(events).toEqual([]);
  });
});
