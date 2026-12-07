import type { DuplicateGroup, DuplicateGroupKind, Flag } from "../types/darkknight";
import {
  AlignmentLimits,
  PreparedRotationBank,
  RotationPerceptualFingerprint,
  getAlignmentLimitsForThreshold,
  matchPreparedRotationBanks,
  popcount32,
  prepareRotationBank,
} from "./rotationPerceptualHash";

export type { RotationPerceptualFingerprint } from "./rotationPerceptualHash";
export {
  computeRotationFingerprint,
  radialChromaDistance,
  rotationFingerprintDistance,
} from "./rotationPerceptualHash";

/** Perceptual 64-bit dHash & Rotation-Tolerant Duplicate/Burst Clustering Engine (`ARCH-071`, `v0.75.0`). */

export interface PerceptualHashEntry {
  photoId: string;
  hash: bigint;
  /** Optional v2 5-angle rotation-tolerant fingerprint + radial chroma guard. */
  fingerprint?: RotationPerceptualFingerprint | null;
  /** Optional EXIF capture timestamp (ms since epoch; omit if unavailable) for burst proximity boost. */
  capturedAtMs?: number | null;
  rating?: number;
  flag?: Flag;
  width?: number;
  height?: number;
  fileSize?: number;
  isVirtualCopy?: boolean;
  parentPhotoId?: string | null;
  sourceKey?: string;
}

const MASK_32 = 0xffffffffn;
const DUPLICATE_HAMMING_THRESHOLD = 4;

export function computeDHash64(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number
): bigint {
  const w = Math.max(0, width | 0), h = Math.max(0, height | 0);
  if (w <= 0 || h <= 0 || rgba.length < 4) return 0n;
  const luma = new Float64Array(9 * 8);

  for (let gy = 0; gy < 8; gy++) {
    const y0 = Math.min(h - 1, Math.floor((gy * h) / 8));
    const y1 = Math.max(y0 + 1, Math.min(h, Math.floor(((gy + 1) * h) / 8)));
    for (let gx = 0; gx < 9; gx++) {
      const x0 = Math.min(w - 1, Math.floor((gx * w) / 9));
      const x1 = Math.max(x0 + 1, Math.min(w, Math.floor(((gx + 1) * w) / 9)));
      let sum = 0, count = 0;
      for (let y = y0; y < y1; y++) {
        const rowOff = y * w;
        for (let x = x0; x < x1; x++) {
          const idx = (rowOff + x) << 2;
          if (idx + 2 >= rgba.length) continue;
          sum += 0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2];
          count += 1;
        }
      }
      luma[gy * 9 + gx] = count > 0 ? sum / count : 0;
    }
  }

  let hash = 0n;
  for (let y = 0; y < 8; y++) {
    const row = y * 9;
    for (let x = 0; x < 8; x++) {
      if (luma[row + x + 1] > luma[row + x]) hash |= 1n << BigInt(y * 8 + x);
    }
  }
  return hash;
}

export function dhashToHex(hash: bigint): string {
  return BigInt.asUintN(64, hash).toString(16).padStart(16, "0");
}

export function hexToDHash64(hex: string): bigint {
  const cleaned = hex.trim().replace(/^0x/i, "");
  return /^[0-9a-fA-F]{1,16}$/.test(cleaned) ? BigInt.asUintN(64, BigInt(`0x${cleaned}`)) : 0n;
}

export function hammingDistance64(a: bigint, b: bigint): number {
  const diff = BigInt.asUintN(64, a ^ b);
  return popcount32(Number(diff & MASK_32)) + popcount32(Number((diff >> 32n) & MASK_32));
}

function compareBestEntry(a: PerceptualHashEntry, b: PerceptualHashEntry): number {
  const rank = (f?: Flag) => (f === "pick" ? 2 : f === "reject" ? 0 : 1);
  if (rank(a.flag) !== rank(b.flag)) return rank(b.flag) - rank(a.flag);
  if ((a.rating ?? 0) !== (b.rating ?? 0)) return (b.rating ?? 0) - (a.rating ?? 0);
  if (Boolean(a.isVirtualCopy) !== Boolean(b.isVirtualCopy)) return a.isVirtualCopy ? 1 : -1;
  const areaDiff = (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0);
  if (areaDiff !== 0) return areaDiff;
  if ((a.fileSize ?? 0) !== (b.fileSize ?? 0)) return (b.fileSize ?? 0) - (a.fileSize ?? 0);
  return a.photoId.localeCompare(b.photoId);
}

function pairMetrics(
  a: PerceptualHashEntry,
  b: PerceptualHashEntry,
  bankA: PreparedRotationBank | null,
  bankB: PreparedRotationBank | null,
  allowTemporalBoost: boolean,
  limits: AlignmentLimits
): { dist: number; isDuplicate: boolean } {
  if ((a.parentPhotoId || a.photoId) === (b.parentPhotoId || b.photoId)) {
    return { dist: 0, isDuplicate: true };
  }
  if (a.sourceKey && b.sourceKey && a.sourceKey === b.sourceKey) {
    return { dist: 0, isDuplicate: true };
  }
  if (bankA && bankB) {
    const m = matchPreparedRotationBanks(bankA, bankB, {
      capturedAtMsA: a.capturedAtMs,
      capturedAtMsB: b.capturedAtMs,
      allowTemporalBoost,
      limits,
    });
    return { dist: m.dist, isDuplicate: m.isDuplicate };
  }
  const d = hammingDistance64(a.hash, b.hash);
  return { dist: d, isDuplicate: d <= DUPLICATE_HAMMING_THRESHOLD };
}

function buildDuplicateGroup(
  entries: readonly PerceptualHashEntry[],
  indices: readonly number[],
  maxDist: number,
  allDuplicate: boolean
): DuplicateGroup {
  const members = indices.map((idx) => entries[idx]).sort(compareBestEntry);
  const kind: DuplicateGroupKind =
    allDuplicate && maxDist <= DUPLICATE_HAMMING_THRESHOLD ? "duplicate" : "burst";
  return {
    id: "",
    kind,
    photoIds: members.map((m) => m.photoId),
    bestPhotoId: members[0].photoId,
    maxHammingDistance: maxDist,
    similarityPct: Math.max(0, Math.min(100, Math.round(((64 - maxDist) / 64) * 100))),
  };
}

function finalizeDuplicateGroups(groups: DuplicateGroup[]): DuplicateGroup[] {
  groups.sort((a, b) =>
    a.kind !== b.kind
      ? a.kind === "duplicate" ? -1 : 1
      : a.maxHammingDistance !== b.maxHammingDistance
        ? a.maxHammingDistance - b.maxHammingDistance
        : b.photoIds.length !== a.photoIds.length
          ? b.photoIds.length - a.photoIds.length
          : a.bestPhotoId.localeCompare(b.bestPhotoId)
  );
  return groups.map((g, idx) => ({ ...g, id: `group-${idx + 1}` }));
}

export function clusterPhotoDuplicates(
  entries: readonly PerceptualHashEntry[],
  maxHamming = 10
): DuplicateGroup[] {
  const n = entries.length;
  if (n < 2) return [];
  const threshold = Math.max(0, Math.min(64, Math.round(maxHamming)));
  const useRotationCompleteLinkage = entries.some((e) => Boolean(e.fingerprint));
  const allowTemporalBoost = threshold > 0;

  if (useRotationCompleteLinkage) {
    // Medoid-Anchored Bounded-Linkage: keeps real 6–14 shot handheld bursts unified while
    // blocking transitive panning chains & cross-day burst false positives (exact Rust parity).
    const limits = getAlignmentLimitsForThreshold(threshold);
    const dHardTs =
      threshold <= DUPLICATE_HAMMING_THRESHOLD
        ? threshold
        : Math.min(64, threshold + Math.max(4, Math.round(threshold * 0.6)));
    const dHardNoTs = Math.min(64, threshold + 2);
    const anchorLimit = Math.min(64, threshold + 1);

    const prepared: Array<PreparedRotationBank | null> = entries.map((e) =>
      e.fingerprint ? prepareRotationBank(e.fingerprint) : null
    );
    const distMatrix = new Uint8Array(n * n);
    const dupMatrix = new Uint8Array(n * n);
    const edges: Array<{ i: number; j: number; d: number }> = [];

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const m = pairMetrics(
          entries[i],
          entries[j],
          prepared[i],
          prepared[j],
          allowTemporalBoost,
          limits
        );
        distMatrix[i * n + j] = m.dist;
        distMatrix[j * n + i] = m.dist;
        dupMatrix[i * n + j] = m.isDuplicate ? 1 : 0;
        dupMatrix[j * n + i] = m.isDuplicate ? 1 : 0;
        if (m.dist <= threshold) edges.push({ i, j, d: m.dist });
      }
    }

    edges.sort((a, b) => a.d - b.d || a.i - b.i || a.j - b.j);
    const memberCluster = Int32Array.from({ length: n }, (_, i) => i);
    const clusterMembers: number[][] = Array.from({ length: n }, (_, i) => [i]);

    for (const edge of edges) {
      const ca = memberCluster[edge.i];
      const cb = memberCluster[edge.j];
      if (ca === cb) continue;
      const listA = clusterMembers[ca];
      const listB = clusterMembers[cb];

      let allHaveTs = true;
      let minTs = Number.POSITIVE_INFINITY;
      let maxTs = Number.NEGATIVE_INFINITY;
      for (const idx of listA) {
        const ts = entries[idx].capturedAtMs;
        if (typeof ts === "number" && ts > 0) {
          if (ts < minTs) minTs = ts;
          if (ts > maxTs) maxTs = ts;
        } else {
          allHaveTs = false;
        }
      }
      for (const idx of listB) {
        const ts = entries[idx].capturedAtMs;
        if (typeof ts === "number" && ts > 0) {
          if (ts < minTs) minTs = ts;
          if (ts > maxTs) maxTs = ts;
        } else {
          allHaveTs = false;
        }
      }

      const dHard = allHaveTs ? dHardTs : dHardNoTs;
      let crossSum = 0;
      let crossCnt = 0;
      let allCrossDups = true;
      let canMerge = true;
      for (let a = 0; a < listA.length && canMerge; a++) {
        const rowOff = listA[a] * n;
        for (let b = 0; b < listB.length; b++) {
          const d = distMatrix[rowOff + listB[b]];
          if (d > dHard) {
            canMerge = false;
            break;
          }
          crossSum += d;
          crossCnt += 1;
          if (!dupMatrix[rowOff + listB[b]]) allCrossDups = false;
        }
      }
      if (!canMerge) continue;
      if (allHaveTs && !allCrossDups && maxTs - minTs > limits.maxBurstSpanMs) continue;
      if (crossCnt > 0 && crossSum > threshold * crossCnt) continue;

      // Medoid Anchor gate
      const unionLen = listA.length + listB.length;
      if (unionLen > 2) {
        const union = [...listA, ...listB];
        let hasAnchor = false;
        for (let u = 0; u < union.length; u++) {
          const rowOff = union[u] * n;
          let ok = true;
          for (let v = 0; v < union.length; v++) {
            if (u === v) continue;
            if (distMatrix[rowOff + union[v]] > anchorLimit) {
              ok = false;
              break;
            }
          }
          if (ok) {
            hasAnchor = true;
            break;
          }
        }
        if (!hasAnchor) continue;
      }

      for (const idx of listB) {
        listA.push(idx);
        memberCluster[idx] = ca;
      }
      clusterMembers[cb] = [];
    }

    const groups: DuplicateGroup[] = [];
    for (const indices of clusterMembers) {
      if (indices.length < 2) continue;
      let maxDist = 0;
      let allDup = true;
      for (let a = 0; a < indices.length; a++) {
        for (let b = a + 1; b < indices.length; b++) {
          const d = distMatrix[indices[a] * n + indices[b]];
          if (d > maxDist) maxDist = d;
          if (!dupMatrix[indices[a] * n + indices[b]]) allDup = false;
        }
      }
      groups.push(buildDuplicateGroup(entries, indices, maxDist, allDup));
    }

    return finalizeDuplicateGroups(groups);
  }

  return clusterSimpleDHashFallback(entries, threshold);
}

/**
 * Non-blocking async variant of `clusterPhotoDuplicates` that yields to the browser main thread
 * every ~10ms during the O(N²) pairwise scoring loop so catalogs of 300–1,000+ photos on mobile
 * NEVER freeze swiping, pinching, or scrolling while producing byte-identical cluster output.
 */
export async function clusterPhotoDuplicatesAsync(
  entries: readonly PerceptualHashEntry[],
  maxHamming = 10,
  sliceBudgetMs = 10
): Promise<DuplicateGroup[]> {
  const n = entries.length;
  if (n < 2) return [];
  const threshold = Math.max(0, Math.min(64, Math.round(maxHamming)));
  const useRotationCompleteLinkage = entries.some((e) => Boolean(e.fingerprint));
  if (!useRotationCompleteLinkage || n <= 24) {
    return clusterPhotoDuplicates(entries, maxHamming);
  }

  const allowTemporalBoost = threshold > 0;
  const limits = getAlignmentLimitsForThreshold(threshold);
  const dHardTs =
    threshold <= DUPLICATE_HAMMING_THRESHOLD
      ? threshold
      : Math.min(64, threshold + Math.max(4, Math.round(threshold * 0.6)));
  const dHardNoTs = Math.min(64, threshold + 2);
  const anchorLimit = Math.min(64, threshold + 1);

  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const yieldFrame = () => new Promise<void>((r) => setTimeout(r, 0));

  const prepared: Array<PreparedRotationBank | null> = new Array(n);
  let sliceStart = now();
  for (let i = 0; i < n; i++) {
    prepared[i] = entries[i].fingerprint ? prepareRotationBank(entries[i].fingerprint!) : null;
    if (now() - sliceStart >= sliceBudgetMs) {
      await yieldFrame();
      sliceStart = now();
    }
  }

  const distMatrix = new Uint8Array(n * n);
  const dupMatrix = new Uint8Array(n * n);
  const edges: Array<{ i: number; j: number; d: number }> = [];

  for (let i = 0; i < n; i++) {
    const rowI = i * n;
    for (let j = i + 1; j < n; j++) {
      const m = pairMetrics(
        entries[i],
        entries[j],
        prepared[i],
        prepared[j],
        allowTemporalBoost,
        limits
      );
      distMatrix[rowI + j] = m.dist;
      distMatrix[j * n + i] = m.dist;
      dupMatrix[rowI + j] = m.isDuplicate ? 1 : 0;
      dupMatrix[j * n + i] = m.isDuplicate ? 1 : 0;
      if (m.dist <= threshold) edges.push({ i, j, d: m.dist });
    }
    if (now() - sliceStart >= sliceBudgetMs) {
      await yieldFrame();
      sliceStart = now();
    }
  }

  edges.sort((a, b) => a.d - b.d || a.i - b.i || a.j - b.j);
  const memberCluster = Int32Array.from({ length: n }, (_, i) => i);
  const clusterMembers: number[][] = Array.from({ length: n }, (_, i) => [i]);

  for (const edge of edges) {
    const ca = memberCluster[edge.i];
    const cb = memberCluster[edge.j];
    if (ca === cb) continue;
    const listA = clusterMembers[ca];
    const listB = clusterMembers[cb];

    let allHaveTs = true;
    let minTs = Number.POSITIVE_INFINITY;
    let maxTs = Number.NEGATIVE_INFINITY;
    for (const idx of listA) {
      const ts = entries[idx].capturedAtMs;
      if (typeof ts === "number" && ts > 0) {
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
      } else {
        allHaveTs = false;
      }
    }
    for (const idx of listB) {
      const ts = entries[idx].capturedAtMs;
      if (typeof ts === "number" && ts > 0) {
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
      } else {
        allHaveTs = false;
      }
    }

    const dHard = allHaveTs ? dHardTs : dHardNoTs;
    let crossSum = 0;
    let crossCnt = 0;
    let allCrossDups = true;
    let canMerge = true;
    for (let a = 0; a < listA.length && canMerge; a++) {
      const rowOff = listA[a] * n;
      for (let b = 0; b < listB.length; b++) {
        const d = distMatrix[rowOff + listB[b]];
        if (d > dHard) {
          canMerge = false;
          break;
        }
        crossSum += d;
        crossCnt += 1;
        if (!dupMatrix[rowOff + listB[b]]) allCrossDups = false;
      }
    }
    if (!canMerge) continue;
    if (allHaveTs && !allCrossDups && maxTs - minTs > limits.maxBurstSpanMs) continue;
    if (crossCnt > 0 && crossSum > threshold * crossCnt) continue;

    const unionLen = listA.length + listB.length;
    if (unionLen > 2) {
      const union = [...listA, ...listB];
      let hasAnchor = false;
      for (let u = 0; u < union.length; u++) {
        const rowOff = union[u] * n;
        let ok = true;
        for (let v = 0; v < union.length; v++) {
          if (u === v) continue;
          if (distMatrix[rowOff + union[v]] > anchorLimit) {
            ok = false;
            break;
          }
        }
        if (ok) {
          hasAnchor = true;
          break;
        }
      }
      if (!hasAnchor) continue;
    }

    for (const idx of listB) {
      listA.push(idx);
      memberCluster[idx] = ca;
    }
    clusterMembers[cb] = [];
  }

  const groups: DuplicateGroup[] = [];
  for (const indices of clusterMembers) {
    if (indices.length < 2) continue;
    let maxDist = 0;
    let allDup = true;
    for (let a = 0; a < indices.length; a++) {
      for (let b = a + 1; b < indices.length; b++) {
        const d = distMatrix[indices[a] * n + indices[b]];
        if (d > maxDist) maxDist = d;
        if (!dupMatrix[indices[a] * n + indices[b]]) allDup = false;
      }
    }
    groups.push(buildDuplicateGroup(entries, indices, maxDist, allDup));
  }

  return finalizeDuplicateGroups(groups);
}

function clusterSimpleDHashFallback(
  entries: readonly PerceptualHashEntry[],
  threshold: number
): DuplicateGroup[] {
  const n = entries.length;

  // Legacy raw-dHash single-linkage path (100% preserved for direct hash-only callers)
  const legacyLimits = getAlignmentLimitsForThreshold(threshold);
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    for (let c = x; c !== r;) { const nxt = parent[c]; parent[c] = r; c = nxt; }
    return r;
  };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (pairMetrics(entries[i], entries[j], null, null, false, legacyLimits).dist <= threshold) {
        const ra = find(i), rb = find(j);
        if (ra !== rb) parent[rb] = ra;
      }
    }
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const list = buckets.get(r);
    if (list) list.push(i); else buckets.set(r, [i]);
  }
  const clusters: number[][] = Array.from(buckets.values());

  const groups: DuplicateGroup[] = [];
  for (const indices of clusters) {
    if (indices.length < 2) continue;
    let maxDist = 0;
    for (let a = 0; a < indices.length; a++) {
      for (let b = a + 1; b < indices.length; b++) {
        const d = pairMetrics(entries[indices[a]], entries[indices[b]], null, null, false, legacyLimits).dist;
        if (d > maxDist) maxDist = d;
      }
    }
    groups.push(buildDuplicateGroup(entries, indices, maxDist, true));
  }

  return finalizeDuplicateGroups(groups);
}

export function deterministicFallbackHash64(seedKey: string): bigint {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < seedKey.length; i++) {
    const ch = seedKey.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i * 31), 0x85ebca6b) >>> 0;
  }
  return (BigInt(h1) << 32n) | BigInt(h2);
}
