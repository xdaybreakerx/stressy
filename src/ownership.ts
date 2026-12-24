export class RunOwnership {
  private releaseGate?: () => void;
  private releaseSession?: () => void;
  get supported(): boolean {
    return !!navigator.locks;
  }
  async occupied(): Promise<boolean> {
    if (!this.supported) return false;
    try {
      const state = await navigator.locks.query();
      return (state.held || []).some(
        lock => lock.name === 'stressy-active' || lock.name?.startsWith('stressy-session-'),
      );
    } catch {
      throw new Error('Cannot verify another tab’s ownership. Close other Stressy tabs before starting.');
    }
  }
  async acquire(id: string): Promise<boolean> {
    if (this.releaseGate) return true;
    if (!this.supported)
      throw new Error('Web Locks unavailable. Single-tab ownership cannot be verified in this browser.');
    return new Promise<boolean>((resolve, reject) => {
      void navigator.locks
        .request('stressy-active', { ifAvailable: true }, async lock => {
          if (!lock) {
            resolve(false);
            return;
          }
          await new Promise<void>(release => {
            this.releaseGate = release;
            void navigator.locks
              .request(`stressy-session-${id}`, { ifAvailable: true }, async sessionLock => {
                if (!sessionLock) {
                  this.release();
                  resolve(false);
                  return;
                }
                await new Promise<void>(done => {
                  this.releaseSession = done;
                  resolve(true);
                });
              })
              .catch(error => {
                this.release();
                reject(error);
              });
          });
        })
        .catch(reject);
    });
  }
  release(): void {
    this.releaseSession?.();
    this.releaseGate?.();
    this.releaseSession = this.releaseGate = undefined;
  }
}
