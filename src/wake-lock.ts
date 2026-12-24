type Sentinel = { release(): Promise<void>; addEventListener(type: 'release', listener: () => void): void };
export class WakeLock {
  private sentinel?: Sentinel;
  private generation = 0;
  constructor(
    private status: (message: string) => void,
    private changed: (acquired: boolean, lost: boolean) => void = () => {},
  ) {}
  async acquire(): Promise<void> {
    const generation = ++this.generation;
    await this.sentinel?.release();
    this.sentinel = undefined;
    const nav = navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<Sentinel> } };
    if (!nav.wakeLock) {
      this.status('Wake lock unavailable. Configure system sleep settings for unattended use.');
      return;
    }
    try {
      const sentinel = await nav.wakeLock.request('screen');
      if (generation !== this.generation) {
        await sentinel.release();
        return;
      }
      this.sentinel = sentinel;
      sentinel.addEventListener('release', () => {
        if (this.sentinel === sentinel) {
          this.sentinel = undefined;
          this.status('Screen wake lock released. Check sleep settings before unattended use.');
          this.changed(false, true);
        }
      });
      this.changed(true, false);
      this.status('Screen wake lock acquired; uninterrupted execution is not guaranteed.');
    } catch {
      this.status('Screen wake lock refused. Configure system sleep settings for unattended use.');
    }
  }
  release(): void {
    this.changed(false, false);
    this.generation++;
    const sentinel = this.sentinel;
    this.sentinel = undefined;
    if (!sentinel) return;
    // The sentinel's own release event is ignored once cleared, so correct the message here.
    this.status('Screen wake lock released.');
    void sentinel.release().catch(() => {});
  }
}
