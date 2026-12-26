import { isLive } from './evidence';
import type { HistoryRecord, Session } from './types';
export interface SessionStore {
  probe(): Promise<void>;
  save(session: Session): Promise<void>;
  latest(): Promise<Session | undefined>;
  /** Rewrites every history row for which `change` returns true after editing it. */
  amend(change: (record: HistoryRecord) => boolean): Promise<void>;
}
export const HISTORY_LIMIT = 20,
  TOTAL_SESSION_LIMIT = 100;
export function retainedSessions<T extends Session | HistoryRecord>(records: T[]): T[] {
  const ordered = records.slice().sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return ordered.filter((s, i) => i < HISTORY_LIMIT || !!s.notes.trim() || !!s.observation || isLive(s));
}
export class IndexedSessionStore implements SessionStore {
  private connection?: Promise<IDBDatabase>;
  private savedPoints = new Map<string, number>();
  private open(): Promise<IDBDatabase> {
    if (!this.connection)
      this.connection = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('stressy', 2);
        let expired = false;
        const timeout = setTimeout(() => {
          expired = true;
          reject(new Error('Local storage opening timed out. Close older Stressy tabs if an upgrade is blocked.'));
        }, 4000);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions');
          if (!db.objectStoreNames.contains('history')) db.createObjectStore('history', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('checkpoints')) {
            const s = db.createObjectStore('checkpoints', { keyPath: ['sessionId', 't'] });
            s.createIndex('sessionId', 'sessionId');
          }
          if (!db.objectStoreNames.contains('anomalies')) {
            const s = db.createObjectStore('anomalies', { keyPath: 'id' });
            s.createIndex('sessionId', 'sessionId');
          }
          const legacy = request.transaction!.objectStore('sessions'),
            get = legacy.get('latest');
          get.onsuccess = () => {
            if (get.result?.schemaVersion === 1) legacy.put(get.result, 'legacy');
          };
        };
        request.onerror = () => {
          clearTimeout(timeout);
          reject(request.error);
        };
        request.onblocked = () => {
          clearTimeout(timeout);
          expired = true;
          reject(new Error('Local storage upgrade blocked. Close older Stressy tabs; their records remain untouched.'));
        };
        request.onsuccess = () => {
          clearTimeout(timeout);
          if (expired) {
            request.result.close();
            return;
          }
          request.result.onversionchange = () => {
            request.result.close();
            this.connection = undefined;
          };
          // The browser closed it, for example because its storage process ended.
          request.result.onclose = () => {
            this.connection = undefined;
          };
          resolve(request.result);
        };
      }).catch(error => {
        this.connection = undefined;
        throw error;
      });
    return this.connection;
  }
  private transaction(db: IDBDatabase, names: string[], mode: IDBTransactionMode): IDBTransaction {
    try {
      // Records exist to survive a crash or power loss, so ask for a flush to disk.
      // Browsers without the option ignore it.
      return db.transaction(names, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
    } catch (error) {
      // A dead connection never recovers; the next call opens a new one.
      if ((error as DOMException).name === 'InvalidStateError') this.connection = undefined;
      throw error;
    }
  }
  private async read<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const r = this.transaction(db, [store], 'readonly').objectStore(store).get(key);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  private async write(names: string[], operation: (tx: IDBTransaction) => void): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = this.transaction(db, names, 'readwrite');
      const timeout = setTimeout(() => {
        tx.abort();
        reject(new Error('Local checkpoint timed out.'));
      }, 4000);
      tx.oncomplete = () => {
        clearTimeout(timeout);
        resolve();
      };
      tx.onerror = tx.onabort = () => {
        clearTimeout(timeout);
        reject(tx.error || new Error('Local storage transaction failed.'));
      };
      try {
        operation(tx);
      } catch (e) {
        tx.abort();
        reject(e);
      }
    });
  }
  async probe(): Promise<void> {
    await this.write(['sessions'], tx => tx.objectStore('sessions').put('verified', 'probe'));
    if ((await this.read('sessions', 'probe')) !== 'verified') throw new Error('Storage readback failed.');
  }
  async list(): Promise<HistoryRecord[]> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const r = this.transaction(db, ['history'], 'readonly').objectStore('history').getAll();
      r.onsuccess = () =>
        resolve(
          r.result.sort((a: HistoryRecord, b: HistoryRecord) => Date.parse(b.startedAt) - Date.parse(a.startedAt)),
        );
      r.onerror = () => reject(r.error);
    });
  }
  async amend(change: (record: HistoryRecord) => boolean): Promise<void> {
    await this.write(['history'], tx => {
      const history = tx.objectStore('history'),
        all = history.getAll();
      all.onsuccess = () => {
        for (const record of all.result as HistoryRecord[]) if (change(record)) history.put(record);
      };
    });
  }
  async legacy(): Promise<Session | undefined> {
    return this.read('sessions', 'legacy');
  }
  private removeChildren(tx: IDBTransaction, id: string): void {
    for (const name of ['checkpoints', 'anomalies']) {
      const request = tx.objectStore(name).index('sessionId').openCursor(IDBKeyRange.only(id));
      request.onsuccess = () => {
        const c = request.result;
        if (c) {
          c.delete();
          c.continue();
        }
      };
    }
  }
  async save(session: Session): Promise<void> {
    if (session.schemaVersion === 1) {
      await this.write(['sessions'], tx => tx.objectStore('sessions').put(session, 'latest'));
      return;
    }
    const { checkpoints = [], anomalies = [], ...record } = session;
    const saved = this.savedPoints.get(session.id),
      since = saved || 0;
    const pruned: string[] = [];
    let full = false,
      failure: unknown;
    await this.write(['sessions', 'history', 'checkpoints', 'anomalies'], tx => {
      // Retention reads the whole history: too slow for every ten-second save, and only
      // a session's first and final saves can change what is kept. Others read their own row.
      const history = tx.objectStore('history'),
        get = saved === undefined || !isLive(session) ? history.getAll() : history.getAll(session.id);
      get.onsuccess = () => {
        try {
          const records = (get.result as HistoryRecord[]).filter(s => s.id !== session.id).concat(record);
          const retained = retainedSessions(records);
          if (!retained.some(s => s.id === record.id)) retained.push(record);
          if (retained.length > TOTAL_SESSION_LIMIT) {
            full = true;
            tx.abort();
            return;
          }
          const ids = new Set(retained.map(s => s.id));
          for (const old of records)
            if (!ids.has(old.id)) {
              pruned.push(old.id);
              history.delete(old.id);
              this.removeChildren(tx, old.id);
            }
          history.put(record);
          tx.objectStore('sessions').put({ id: session.id, schemaVersion: 2 }, 'latest');
          for (const point of checkpoints) if (point.t >= since) tx.objectStore('checkpoints').put(point);
          if (checkpoints.length && checkpoints[0].t > 0) {
            const cursor = tx
              .objectStore('checkpoints')
              .openCursor(IDBKeyRange.bound([session.id, 0], [session.id, checkpoints[0].t], false, true));
            cursor.onsuccess = () => {
              const c = cursor.result;
              if (c) {
                c.delete();
                c.continue();
              }
            };
          }
          const stored = tx.objectStore('anomalies'),
            existing = stored.index('sessionId').openCursor(IDBKeyRange.only(session.id)),
            valid = new Set(anomalies.map(a => a.id));
          existing.onsuccess = () => {
            const c = existing.result;
            if (c) {
              if (!valid.has(c.primaryKey as string)) c.delete();
              c.continue();
            }
          };
          for (const anomaly of anomalies) stored.put(anomaly);
        } catch (e) {
          failure = e;
          tx.abort();
        }
      };
    }).catch(error => {
      if (failure !== undefined) throw Object.assign(new Error(error.message), { cause: failure });
      if (!full) throw error;
      throw new Error(
        `Local history is full: ${TOTAL_SESSION_LIMIT} sessions are kept and none can be removed automatically. Export this run, then delete older records in Sessions`,
      );
    });
    for (const id of pruned) this.savedPoints.delete(id);
    this.savedPoints.set(session.id, checkpoints.length ? checkpoints[checkpoints.length - 1].t : since);
  }
  async get(id: string): Promise<Session | undefined> {
    const session = await this.read<Session>('history', id);
    if (!session) return;
    const db = await this.open();
    const children = await Promise.all(
      ['checkpoints', 'anomalies'].map(
        name =>
          new Promise<unknown[]>((resolve, reject) => {
            const r = this.transaction(db, [name], 'readonly')
              .objectStore(name)
              .index('sessionId')
              .getAll(IDBKeyRange.only(id));
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          }),
      ),
    );
    session.checkpoints = children[0] as Session['checkpoints'];
    session.anomalies = children[1] as Session['anomalies'];
    return session;
  }
  async latest(): Promise<Session | undefined> {
    const saved = await this.read<Session>('sessions', 'latest');
    return saved?.schemaVersion === 2 ? this.get(saved.id) : saved;
  }
  private forgetLatest(tx: IDBTransaction, id: string): void {
    const r = tx.objectStore('sessions').get('latest');
    r.onsuccess = () => {
      if (r.result?.id === id) tx.objectStore('sessions').delete('latest');
    };
  }
  /** Keeps the record in history but stops reopening it on load after the technician leaves Review. */
  async dismissLatest(id: string): Promise<void> {
    await this.write(['sessions'], tx => this.forgetLatest(tx, id));
  }
  async delete(id: string): Promise<void> {
    await this.write(['sessions', 'history', 'checkpoints', 'anomalies'], tx => {
      tx.objectStore('history').delete(id);
      this.removeChildren(tx, id);
      this.forgetLatest(tx, id);
    });
    this.savedPoints.delete(id);
  }
  async clear(): Promise<void> {
    await this.write(['sessions', 'history', 'checkpoints', 'anomalies'], tx => {
      for (const name of ['sessions', 'history', 'checkpoints', 'anomalies']) tx.objectStore(name).clear();
    });
    this.savedPoints.clear();
  }
}
