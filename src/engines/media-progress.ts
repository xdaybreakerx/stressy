export interface MediaSample {
  currentTime: number;
  frames?: number;
  paused: boolean;
  seeking: boolean;
  readyState: number;
  duration?: number;
  ended?: boolean;
  networkState?: number;
  loops?: number;
}

/** Each stream must progress; their observations need not arrive in the same poll. */
export class MediaProgress {
  private previous: MediaSample[] = [];
  private progressedAt: number[] = [];
  private confirmedAt = 0;
  private advances = 0;

  reset(samples: MediaSample[], now: number): void {
    this.previous = samples;
    this.progressedAt = samples.map(() => now);
    this.confirmedAt = now;
  }

  sample(samples: MediaSample[], now: number): { counters: Record<string, number>; progressAgeMs: number } {
    const counters: Record<string, number> = {};
    samples.forEach((sample, i) => {
      const previous = this.previous[i];
      const framesAdvanced =
        sample.frames !== undefined && previous.frames !== undefined && sample.frames > previous.frames;
      if (
        !sample.paused &&
        !sample.seeking &&
        sample.readyState >= 2 &&
        (sample.currentTime !== previous.currentTime || framesAdvanced)
      )
        this.progressedAt[i] = now;
      const prefix = `stream${i + 1}`;
      counters[`${prefix}Time`] = sample.currentTime;
      counters[`${prefix}ProgressAgeMs`] = Math.max(0, now - this.progressedAt[i]);
      counters[`${prefix}Paused`] = Number(sample.paused);
      counters[`${prefix}Seeking`] = Number(sample.seeking);
      counters[`${prefix}ReadyState`] = sample.readyState;
      if (sample.frames !== undefined) counters[`${prefix}Frames`] = sample.frames;
      if (sample.duration !== undefined && Number.isFinite(sample.duration))
        counters[`${prefix}Duration`] = sample.duration;
      if (sample.ended !== undefined) counters[`${prefix}Ended`] = Number(sample.ended);
      if (sample.networkState !== undefined) counters[`${prefix}NetworkState`] = sample.networkState;
      if (sample.loops !== undefined) counters[`${prefix}Loops`] = sample.loops;
    });
    const oldest = Math.min(...this.progressedAt);
    if (oldest > this.confirmedAt) {
      this.advances++;
      this.confirmedAt = oldest;
    }
    this.previous = samples;
    counters.playbackAdvances = this.advances;
    counters.playingStreams = samples.filter(sample => !sample.paused).length;
    counters.decodedFrames = samples.reduce((sum, sample) => sum + (sample.frames || 0), 0);
    return { counters, progressAgeMs: Math.max(0, now - oldest) };
  }
}
