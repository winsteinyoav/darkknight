import {
  IDB_OUTBOX_BLOBS_STORE,
  invalidateSharedMediaIdb,
  openMediaIdb,
} from "./browserIdbCache";

function isInvalidStateError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "InvalidStateError";
}

export const MAX_ANDROID_SHARE_BATCH = 10;
export const MAX_ANDROID_SHARE_BYTES = 45 * 1024 * 1024;
export const MAX_IOS_RAM_OUTBOX_BLOBS = 1000;
const MAX_NON_IOS_RAM_OUTBOX_BLOBS = 20;

/**
 * Returns true on iPhone/iPad/iPod Safari/WebKit (including iPadOS desktop-class UA
 * which reports `MacIntel` with multi-touch). Safe when `navigator` is undefined.
 */
export function isIosShareEnvironment(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = typeof navigator.userAgent === "string" ? navigator.userAgent : "";
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  const platform = typeof navigator.platform === "string" ? navigator.platform : "";
  const maxTouchPoints =
    typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : 0;
  return platform === "MacIntel" && maxTouchPoints > 1;
}

/**
 * iOS Safari supports sharing 78–200+ photos in a single "Save Images" Share Sheet.
 * Android Chrome / other browsers enforce a 10-file Web Share cap.
 */
export function getMaxShareBatchSize(): number {
  return isIosShareEnvironment() ? Number.POSITIVE_INFINITY : MAX_ANDROID_SHARE_BATCH;
}

function getRamOutboxBlobCap(): number {
  return isIosShareEnvironment() ? MAX_IOS_RAM_OUTBOX_BLOBS : MAX_NON_IOS_RAM_OUTBOX_BLOBS;
}

const ramBlobLru = new Map<string, Blob>();

export function resetOutboxRamBlobsForTests(): void {
  ramBlobLru.clear();
}

function setRamLru(key: string, blob: Blob): void {
  if (ramBlobLru.has(key)) ramBlobLru.delete(key);
  ramBlobLru.set(key, blob);
  const cap = getRamOutboxBlobCap();
  while (ramBlobLru.size > cap) {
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

async function readOutboxBlobBatchFromIdb(
  missingKeys: readonly string[]
): Promise<{ found: Array<[string, Blob]>; invalidState: boolean }> {
  if (missingKeys.length === 0) return { found: [], invalidState: false };
  const db = await openMediaIdb();
  if (!db || !db.objectStoreNames.contains(IDB_OUTBOX_BLOBS_STORE)) {
    return { found: [], invalidState: false };
  }
  return new Promise((resolve) => {
    let settled = false;
    const found: Array<[string, Blob]> = [];
    let sawInvalidState = false;
    let completed = 0;

    const done = (invalidState = false) => {
      if (!settled) {
        settled = true;
        resolve({ found, invalidState: invalidState || sawInvalidState });
      }
    };

    try {
      const tx = db.transaction(IDB_OUTBOX_BLOBS_STORE, "readonly");
      const store = tx.objectStore(IDB_OUTBOX_BLOBS_STORE);

      const onReqDone = () => {
        completed += 1;
        if (completed >= missingKeys.length) {
          done(false);
        }
      };

      tx.oncomplete = () => done(false);
      tx.onerror = () => done(isInvalidStateError(tx.error));
      tx.onabort = () => done(isInvalidStateError(tx.error));

      for (const key of missingKeys) {
        const req = store.get(key);
        req.onsuccess = () => {
          const res = req.result;
          if (res instanceof Blob) {
            found.push([key, res]);
          }
          onReqDone();
        };
        req.onerror = () => {
          if (isInvalidStateError(req.error ?? tx.error)) {
            sawInvalidState = true;
          }
          onReqDone();
        };
      }
    } catch (err) {
      done(isInvalidStateError(err));
    }
  });
}

/**
 * Pre-warms ready Outbox blobs from IndexedDB into the RAM LRU in a single readonly
 * IDB transaction (up to 1000 on iOS for unlimited single-tap gallery saves, 20 on non-iOS).
 */
export async function prewarmOutboxBlobs(keys: readonly string[]): Promise<number> {
  const cap = getRamOutboxBlobCap();
  const targetKeys = Array.from(new Set(keys)).slice(0, cap);
  if (targetKeys.length === 0) return 0;

  const missing: string[] = [];
  for (const key of targetKeys) {
    const cached = getCachedOutboxBlobSync(key);
    if (!cached) {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    const first = await readOutboxBlobBatchFromIdb(missing);
    for (const [key, blob] of first.found) {
      setRamLru(key, blob);
    }
    if (first.invalidState) {
      const remaining = missing.filter((k) => !ramBlobLru.has(k));
      if (remaining.length > 0) {
        invalidateSharedMediaIdb();
        const retry = await readOutboxBlobBatchFromIdb(remaining);
        for (const [key, blob] of retry.found) {
          setRamLru(key, blob);
        }
      }
    }
  }

  let warmed = 0;
  for (const key of targetKeys) {
    if (ramBlobLru.has(key)) warmed += 1;
  }
  return warmed;
}

/** Persists a pre-rendered edited JPEG Blob for Outbox delivery / 1-tap iPhone Share Sheet. */
export async function saveOutboxBlobToIdb(key: string, blob: Blob): Promise<boolean> {
  setRamLru(key, blob);
  const attemptWrite = async (): Promise<{ ok: boolean; invalidState: boolean }> => {
    const db = await openMediaIdb();
    if (!db || !db.objectStoreNames.contains(IDB_OUTBOX_BLOBS_STORE)) {
      return { ok: false, invalidState: false };
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok: boolean, invalidState = false) => {
        if (!settled) {
          settled = true;
          resolve({ ok, invalidState });
        }
      };
      try {
        const tx = db.transaction(IDB_OUTBOX_BLOBS_STORE, "readwrite");
        tx.objectStore(IDB_OUTBOX_BLOBS_STORE).put(blob, key);
        tx.oncomplete = () => done(true);
        tx.onerror = () => done(false, isInvalidStateError(tx.error));
        tx.onabort = () => done(false, isInvalidStateError(tx.error));
      } catch (err) {
        done(false, isInvalidStateError(err));
      }
    });
  };

  const first = await attemptWrite();
  if (first.ok || !first.invalidState) return first.ok;
  invalidateSharedMediaIdb();
  const retry = await attemptWrite();
  return retry.ok;
}

/** Loads a pre-rendered Outbox JPEG Blob from bounded RAM LRU or IndexedDB v3. */
export async function loadOutboxBlobFromIdb(key: string): Promise<Blob | null> {
  const ram = getCachedOutboxBlobSync(key);
  if (ram) return ram;

  const attemptRead = async (): Promise<{ blob: Blob | null; invalidState: boolean }> => {
    const db = await openMediaIdb();
    if (!db || !db.objectStoreNames.contains(IDB_OUTBOX_BLOBS_STORE)) {
      return { blob: null, invalidState: false };
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (blob: Blob | null, invalidState = false) => {
        if (!settled) {
          settled = true;
          resolve({ blob, invalidState });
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
        req.onerror = () => done(null, isInvalidStateError(req.error ?? tx.error));
        tx.onerror = () => done(null, isInvalidStateError(tx.error ?? req.error));
        tx.onabort = () => done(null, isInvalidStateError(tx.error ?? req.error));
      } catch (err) {
        done(null, isInvalidStateError(err));
      }
    });
  };

  const first = await attemptRead();
  if (first.blob || !first.invalidState) return first.blob;
  invalidateSharedMediaIdb();
  const retry = await attemptRead();
  return retry.blob;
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
