import { IDB_OUTBOX_BLOBS_STORE, openMediaIdb } from "./browserIdbCache";

const MAX_RAM_OUTBOX_BLOBS = 10;
const ramBlobLru = new Map<string, Blob>();

function setRamLru(key: string, blob: Blob): void {
  if (ramBlobLru.has(key)) ramBlobLru.delete(key);
  ramBlobLru.set(key, blob);
  while (ramBlobLru.size > MAX_RAM_OUTBOX_BLOBS) {
    const oldest = ramBlobLru.keys().next().value;
    if (oldest !== undefined) ramBlobLru.delete(oldest);
    else break;
  }
}

/** Synchronous RAM cache hit for 0ms iOS Safari `navigator.share({ files })` user-gesture safety. */
export function getCachedOutboxBlobSync(key: string): Blob | null {
  const blob = ramBlobLru.get(key) ?? null;
  if (blob) setRamLru(key, blob);
  return blob;
}

/** Pre-warms up to 10 ready Outbox blobs from IndexedDB into the bounded RAM LRU. */
export async function prewarmOutboxBlobs(keys: readonly string[]): Promise<number> {
  let warmed = 0;
  for (const key of keys.slice(0, MAX_RAM_OUTBOX_BLOBS)) {
    if (ramBlobLru.has(key)) {
      warmed += 1;
      continue;
    }
    const blob = await loadOutboxBlobFromIdb(key);
    if (blob) warmed += 1;
  }
  return warmed;
}

/** Persists a pre-rendered edited JPEG Blob for Outbox delivery / 1-tap iPhone Share Sheet. */
export async function saveOutboxBlobToIdb(key: string, blob: Blob): Promise<boolean> {
  setRamLru(key, blob);
  const db = await openMediaIdb();
  if (!db || !db.objectStoreNames.contains(IDB_OUTBOX_BLOBS_STORE)) return false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    try {
      const tx = db.transaction(IDB_OUTBOX_BLOBS_STORE, "readwrite");
      tx.objectStore(IDB_OUTBOX_BLOBS_STORE).put(blob, key);
      tx.oncomplete = () => done(true);
      tx.onerror = () => done(false);
      tx.onabort = () => done(false);
    } catch {
      done(false);
    }
  });
}

/** Loads a pre-rendered Outbox JPEG Blob from bounded RAM LRU or IndexedDB v3. */
export async function loadOutboxBlobFromIdb(key: string): Promise<Blob | null> {
  const ram = getCachedOutboxBlobSync(key);
  if (ram) return ram;
  const db = await openMediaIdb();
  if (!db || !db.objectStoreNames.contains(IDB_OUTBOX_BLOBS_STORE)) return null;
  return new Promise<Blob | null>((resolve) => {
    let settled = false;
    const done = (val: Blob | null) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    try {
      const tx = db.transaction(IDB_OUTBOX_BLOBS_STORE, "readonly");
      const req = tx.objectStore(IDB_OUTBOX_BLOBS_STORE).get(key);
      req.onsuccess = () => {
        const res = req.result;
        if (res instanceof Blob) {
          setRamLru(key, res);
          done(res);
        } else {
          done(null);
        }
      };
      req.onerror = () => done(null);
      tx.onerror = () => done(null);
      tx.onabort = () => done(null);
    } catch {
      done(null);
    }
  });
}

/** Deletes a delivered or cancelled Outbox Blob from RAM and IndexedDB immediately. */
export async function deleteOutboxBlobFromIdb(key: string): Promise<void> {
  ramBlobLru.delete(key);
  const db = await openMediaIdb();
  if (!db || !db.objectStoreNames.contains(IDB_OUTBOX_BLOBS_STORE)) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    try {
      const tx = db.transaction(IDB_OUTBOX_BLOBS_STORE, "readwrite");
      tx.objectStore(IDB_OUTBOX_BLOBS_STORE).delete(key);
      tx.oncomplete = done;
      tx.onerror = done;
      tx.onabort = done;
    } catch {
      done();
    }
  });
}
