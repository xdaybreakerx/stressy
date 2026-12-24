import { describe, expect, it } from 'vitest';
import { MediaProgress, type MediaSample } from '../../src/engines/media-progress';

const sample = (currentTime = 0, frames?: number): MediaSample => ({
  currentTime,
  frames,
  paused: false,
  seeking: false,
  readyState: 4,
});

describe('independent media progress', () => {
  it('accepts four streams advancing in different polls without requiring simultaneous progress', () => {
    const progress = new MediaProgress();
    let samples = Array.from({ length: 4 }, () => sample());
    progress.reset(samples, 0);
    for (let second = 1; second <= 12; second++) {
      const i = (second - 1) % 4;
      samples = samples.map((s, j) => (j === i ? sample(s.currentTime + 1) : s));
      const result = progress.sample(samples, second * 1000);
      expect(result.progressAgeMs).toBeLessThanOrEqual(3000);
      expect(result.counters.playbackAdvances).toBe(Math.max(0, second - 3));
    }
  });

  it('keeps the frozen stream timestamp while the other three keep advancing', () => {
    const progress = new MediaProgress();
    progress.reset(
      Array.from({ length: 4 }, () => sample(0, 0)),
      0,
    );
    const result = progress.sample([sample(6, 180), sample(6, 180), sample(0, 0), sample(6, 180)], 6000);
    expect(result.progressAgeMs).toBe(6000);
    expect(result.counters.playbackAdvances).toBe(0);
    expect(result.counters.stream3ProgressAgeMs).toBe(6000);
    expect(result.counters.stream3Time).toBe(0);
    expect(result.counters.stream3Frames).toBe(0);
  });

  it('recognises frame progress when a loop or rounded clock yields the same sampled time', () => {
    const progress = new MediaProgress();
    progress.reset([sample(1, 30)], 0);
    expect(progress.sample([sample(1, 60)], 1000).progressAgeMs).toBe(0);
    expect(progress.sample([sample(1, 90)], 2000).counters.playbackAdvances).toBe(2);
  });

  it('accepts loop wraparound without a frame-counter API', () => {
    const progress = new MediaProgress();
    progress.reset([sample(5.9)], 0);
    const result = progress.sample([sample(0.9)], 1000);
    expect(result.progressAgeMs).toBe(0);
    expect(result.counters.playbackAdvances).toBe(1);
    expect(result.counters.stream1Frames).toBeUndefined();
  });

  it.each(['paused', 'seeking', 'unready'])('does not treat %s clock or frame changes as playback', reason => {
    const progress = new MediaProgress();
    progress.reset([sample(0, 0)], 0);
    const next = {
      ...sample(6, 180),
      paused: reason === 'paused',
      seeking: reason === 'seeking',
      readyState: reason === 'unready' ? 1 : 4,
    };
    const result = progress.sample([next], 6000);
    expect(result.progressAgeMs).toBe(6000);
    expect(result.counters.playbackAdvances).toBe(0);
  });

  it('resets observation times at explicit resume and preserves cumulative advances', () => {
    const progress = new MediaProgress();
    progress.reset([sample()], 0);
    progress.sample([sample(1)], 1000);
    progress.reset([sample(1)], 10000);
    const result = progress.sample([sample(2)], 11000);
    expect(result.progressAgeMs).toBe(0);
    expect(result.counters.playbackAdvances).toBe(2);
  });
});
