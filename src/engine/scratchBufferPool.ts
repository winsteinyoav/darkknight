/**
 * ARCH-045 — Zero-GC Pooled Scratch Buffers
 *
 * Bounded LRU pool of reusable Float32Array and Uint8ClampedArray scratch
 * buffers keyed by pipeline stage name so repeated frames at the same size
 * perform zero new TypedArray allocations after warmup.
 */

export interface ScratchPoolStats {
  allocations: number;
  hits: number;
  entryCount: number;
  totalBytes: number;
  maxBytes: number;
}

const MAX_POOL_ENTRIES = 32;
const MAX_POOL_BYTES = 32 * 1024 * 1024; // 32 MB bounded cap
const MAX_ENTRY_BYTES = 16 * 1024 * 1024; // 16 MB single-buffer cap

const EMPTY_F32 = new Float32Array(0);
const EMPTY_U8C = new Uint8ClampedArray(0);

type PoolEntry = Float32Array | Uint8ClampedArray;

const pool = new Map<string, PoolEntry>();
let totalBytes = 0;
let allocations = 0;
let hits = 0;

function evictToFit(incomingBytes: number): void {
  while (
    pool.size > 0 &&
    (totalBytes + incomingBytes > MAX_POOL_BYTES || pool.size >= MAX_POOL_ENTRIES)
  ) {
    const oldestKey = pool.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = pool.get(oldestKey);
    pool.delete(oldestKey);
    if (evicted) totalBytes -= evicted.byteLength;
  }
}

function touchEntry(key: string, entry: PoolEntry): void {
  pool.delete(key);
  pool.set(key, entry);
}

/**
 * Acquires a reusable Float32Array of exact length `length` for `key`.
 * Reuses existing pooled capacity with zero new allocations after warmup.
 */
export function acquireFloat32Scratch(key: string, length: number): Float32Array {
  const safeLen = Number.isFinite(length) && length > 0 ? Math.floor(length) : 0;
  if (safeLen === 0) return EMPTY_F32;

  const mapKey = `f32:${key}`;
  const existing = pool.get(mapKey);
  if (existing instanceof Float32Array && existing.length >= safeLen) {
    hits += 1;
    touchEntry(mapKey, existing);
    return existing.length === safeLen ? existing : existing.subarray(0, safeLen);
  }

  const next = new Float32Array(safeLen);
  allocations += 1;
  if (existing) {
    pool.delete(mapKey);
    totalBytes -= existing.byteLength;
  }
  if (next.byteLength <= MAX_ENTRY_BYTES) {
    evictToFit(next.byteLength);
    pool.set(mapKey, next);
    totalBytes += next.byteLength;
  }
  return next;
}

/**
 * Acquires a reusable Uint8ClampedArray of exact length `length` for `key`.
 * Reuses existing pooled capacity with zero new allocations after warmup.
 */
export function acquireUint8ClampedScratch(
  key: string,
  length: number
): Uint8ClampedArray {
  const safeLen = Number.isFinite(length) && length > 0 ? Math.floor(length) : 0;
  if (safeLen === 0) return EMPTY_U8C;

  const mapKey = `u8c:${key}`;
  const existing = pool.get(mapKey);
  if (existing instanceof Uint8ClampedArray && existing.length >= safeLen) {
    hits += 1;
    touchEntry(mapKey, existing);
    return existing.length === safeLen ? existing : existing.subarray(0, safeLen);
  }

  const next = new Uint8ClampedArray(safeLen);
  allocations += 1;
  if (existing) {
    pool.delete(mapKey);
    totalBytes -= existing.byteLength;
  }
  if (next.byteLength <= MAX_ENTRY_BYTES) {
    evictToFit(next.byteLength);
    pool.set(mapKey, next);
    totalBytes += next.byteLength;
  }
  return next;
}

export function getScratchPoolStats(): ScratchPoolStats {
  return {
    allocations,
    hits,
    entryCount: pool.size,
    totalBytes,
    maxBytes: MAX_POOL_BYTES,
  };
}

export function resetScratchPool(): void {
  pool.clear();
  totalBytes = 0;
  allocations = 0;
  hits = 0;
}
