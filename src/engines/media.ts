import { BaseEngine } from './base';
import type { Capability, EngineConfig } from '../types';
import { MediaProgress, type MediaSample } from './media-progress';

export const MEDIA_URL = `${import.meta.env.BASE_URL}media/stress-pattern.mp4`;
export class MediaEngine extends BaseEngine {
  readonly id = 'media';
  private videos: HTMLVideoElement[] = [];
  private interval?: ReturnType<typeof setInterval>;
  private progress = new MediaProgress();
  private generation = 0;
  private loops: number[] = [];
  private pendingRepeats = new Set<HTMLVideoElement>();
  constructor(private container: HTMLElement) {
    super();
  }
  private video(): HTMLVideoElement {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = MEDIA_URL;
    // Preview uses the assessed muted-colour clip; suppress native popout controls where supported.
    video.setAttribute('aria-hidden', 'true');
    video.tabIndex = -1;
    video.disablePictureInPicture = true;
    video.disableRemotePlayback = true;
    video.setAttribute('controlslist', 'nofullscreen noremoteplayback');
    return video;
  }
  async probe(): Promise<Capability> {
    const video = this.video();
    try {
      if (!video.canPlayType('video/mp4; codecs="avc1.42E01F"')) throw new Error('Bundled H.264 media is unsupported.');
      await new Promise<void>((resolve, reject) => {
        const done = (error?: Error) => {
          clearTimeout(timer);
          video.onloadeddata = video.onerror = null;
          error ? reject(error) : resolve();
        };
        const timer = setTimeout(() => done(new Error('Bundled video loading timed out.')), 8000);
        video.onloadeddata = () => done();
        video.onerror = () => done(new Error('Bundled video could not decode.'));
        video.load();
      });
      return {
        available: true,
        reason: 'Bundled H.264 frame decoded. Playback is checked at Start; hardware acceleration is unknown.',
      };
    } catch (error) {
      return { available: false, reason: String(error) };
    } finally {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
  }
  async start(sessionId: string, config: EngineConfig): Promise<void> {
    this.dispose();
    this.sessionId = sessionId;
    this.progress = new MediaProgress();
    this.videos = Array.from({ length: config.streams }, () => this.video());
    this.loops = this.videos.map(() => 0);
    this.container.dataset.streams = String(this.videos.length);
    this.container.replaceChildren(
      ...this.videos.map(video => {
        const tile = document.createElement('div');
        tile.className = 'media-tile';
        tile.append(video);
        return tile;
      }),
    );
    for (const video of this.videos) {
      video.onerror = () => this.error('Local media playback failed.');
      video.onended = () => this.repeat(video);
      video.onseeked = () => this.playRepeated(video);
    }
    try {
      await this.resume();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
  private repeat(video: HTMLVideoElement): void {
    if (!this.running || !video.ended) return;
    const index = this.videos.indexOf(video),
      generation = this.generation;
    if (index < 0) return;
    this.loops[index]++;
    // Stop the native player before rewinding and wait for seek completion.
    // Requesting play during the rewind can leave it "playing" at zero without
    // advancing. Neither this transition nor its events reset progress age.
    this.pendingRepeats.add(video);
    try {
      video.pause();
      video.currentTime = 0;
    } catch (error) {
      this.pendingRepeats.delete(video);
      this.repeatFailed(index, generation, error);
    }
  }
  private playRepeated(video: HTMLVideoElement): void {
    if (!this.running || video.seeking || !this.pendingRepeats.delete(video)) return;
    const index = this.videos.indexOf(video),
      generation = this.generation;
    if (index < 0) return;
    try {
      void video.play().catch(error => this.repeatFailed(index, generation, error));
    } catch (error) {
      this.repeatFailed(index, generation, error);
    }
  }
  private repeatFailed(index: number, generation: number, error: unknown): void {
    if (this.running && generation === this.generation)
      this.error(`Local media repeat failed for stream ${index + 1}: ${String(error)}`);
  }
  pause(): void {
    this.generation++;
    this.running = false;
    this.pendingRepeats.clear();
    clearInterval(this.interval);
    for (const video of this.videos) video.pause();
  }
  private async resume(): Promise<void> {
    // Call play() synchronously for every element while the Start/Resume gesture is
    // still active. Loading and CPU/GPU setup may finish asynchronously afterwards.
    const plays = this.videos.map(video => video.play());
    const generation = this.generation;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(plays),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Media playback startup timed out.')), 5000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    if (generation !== this.generation) throw new Error('Media startup was cancelled.');
    this.running = true;
    this.progress.reset(this.samples(), performance.now());
    clearInterval(this.interval);
    this.interval = setInterval(() => {
      const { counters, progressAgeMs } = this.progress.sample(this.samples(), performance.now());
      this.activity(counters, progressAgeMs);
    }, 1000);
  }
  private samples(): MediaSample[] {
    return this.videos.map((video, i) => ({
      currentTime: video.currentTime,
      frames: video.getVideoPlaybackQuality?.().totalVideoFrames,
      paused: video.paused,
      seeking: video.seeking,
      readyState: video.readyState,
      duration: video.duration,
      ended: video.ended,
      networkState: video.networkState,
      loops: this.loops[i],
    }));
  }
  async stop(): Promise<void> {
    this.dispose();
  }
  dispose(): void {
    this.pause();
    for (const video of this.videos) {
      video.onended = video.onseeked = video.onerror = null;
      video.removeAttribute('src');
      video.load();
      video.remove();
    }
    this.videos = [];
    this.loops = [];
    this.sessionId = '';
    this.container.replaceChildren();
    delete this.container.dataset.streams;
  }
}
