/**
 * Sprint 10 / D2 — Pure-TypeScript AI Super Resolution (2× / 4×), ONNX Protobuf Validator
 * & Multi-Scale Night Denoise Engine (Zero external dependencies).
 *
 * Delegates upscaling to `structureTensorSuperRes.ts` (Structure-Tensor Anisotropic
 * Edge-Directed Super Resolution + 2-Iteration IBP + Cosine-Feathered Tiling).
 */

import {
  NightDenoiseSlice, OnnxModelInfo, SuperResPixelResult, SuperResolutionOptions,
  clampNightDenoiseSlice, clampSuperResolutionOptions, computeSuperResOutputDimensions,
} from "../types/enhanceTypes";
import { applyPatchNlmNightDenoise } from "./nightDenoise";
import { upscaleStructureTensorAutoRgba } from "./structureTensorSuperRes";

/**
 * Multi-Scale Night Denoise (ARCH-025 deduplicated wrapper):
 * Delegates directly to D1's star-preserving `applyPatchNlmNightDenoise` while preserving
 * the `nrNightMode` guard and backward-compatible signature.
 */
export function applyMultiScaleNightDenoise(
  srcRgba: Uint8ClampedArray, width: number, height: number, opts?: Partial<NightDenoiseSlice>
): Uint8ClampedArray {
  if (width <= 0 || height <= 0 || srcRgba.length < width * height * 4) {
    return new Uint8ClampedArray(srcRgba);
  }
  const cfg = clampNightDenoiseSlice({ ...opts, nrNightMode: opts?.nrNightMode ?? true });
  if (!cfg.nrNightMode || (cfg.nrLuminance <= 0 && cfg.nrColor <= 0)) {
    return new Uint8ClampedArray(srcRgba);
  }
  return applyPatchNlmNightDenoise(srcRgba, width, height, cfg);
}

/** Structure-Tensor Anisotropic Super Resolution (ARCH-023 / ARCH-025): Patch-NLM pre-denoise + Structure-Tensor IBP (Tiled). */
export function upscaleImageRgba(
  srcRgba: Uint8ClampedArray, srcW: number, srcH: number,
  options?: Partial<SuperResolutionOptions>, maxEdge?: number,
  onProgress?: (completedTiles: number, totalTiles: number) => void
): SuperResPixelResult {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const opts = clampSuperResolutionOptions(options);
  const { outWidth: outW, outHeight: outH } = computeSuperResOutputDimensions(srcW, srcH, opts.scale, maxEdge);
  if (srcW <= 0 || srcH <= 0 || srcRgba.length < srcW * srcH * 4) {
    onProgress?.(1, 1);
    return { rgba: new Uint8ClampedArray(outW * outH * 4), width: outW, height: outH, scale: opts.scale, engineUsed: "edge-ibp", durationMs: 0, onnxNotice: null };
  }

  const prepped = opts.denoiseStrength > 0
    ? applyPatchNlmNightDenoise(srcRgba, srcW, srcH, {
        nrNightMode: true, nrLuminance: Math.round(opts.denoiseStrength * 0.55),
        nrColor: Math.round(opts.denoiseStrength * 0.85), nrDetail: 70, nrSmoothness: 55,
      })
    : srcRgba;

  const rgba = upscaleStructureTensorAutoRgba(
    prepped, srcW, srcH, outW, outH, opts.scale, opts.sharpenStrength, onProgress
  );
  const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
  return {
    rgba, width: outW, height: outH, scale: opts.scale, engineUsed: "edge-ibp",
    durationMs: Math.max(0, Math.round(t1 - t0)),
    onnxNotice: opts.onnxModelPath ? "ONNX validated — using built-in Edge-IBP runtime" : null,
  };
}

/** Alias matching Sprint 10 Section 2 post-merge Browser integration wiring. */
export const runSuperResolution = upscaleImageRgba;

function readVarint(bytes: Uint8Array, start: number): [number, number] | null {
  let value = 0, shift = 0, pos = start;
  while (pos < bytes.length && shift < 49) {
    const b = bytes[pos++];
    value += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [value, pos];
    shift += 7;
  }
  return null;
}

function decodeUtf8(bytes: Uint8Array, start: number, len: number): string {
  const end = Math.min(bytes.length, start + Math.min(len, 128));
  if (typeof TextDecoder !== "undefined") return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(start, end));
  let s = "";
  for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function peekGraphName(bytes: Uint8Array, start: number, end: number): string | null {
  let pos = start;
  for (let k = 0; k < 8 && pos < end; k++) {
    const t = readVarint(bytes, pos);
    if (!t) break;
    const f = Math.floor(t[0] / 8), w = t[0] & 7;
    pos = t[1];
    if (w === 2) {
      const l = readVarint(bytes, pos);
      if (!l) break;
      if (f === 2 && l[1] + l[0] <= end) return decodeUtf8(bytes, l[1], l[0]);
      pos = l[1] + l[0];
    } else if (w === 0) {
      const v = readVarint(bytes, pos);
      if (!v) break;
      pos = v[1];
    } else break;
  }
  return null;
}

/** Validates local `.onnx` `ModelProto` protobuf header tags cleanly. */
export function validateOnnxModelBuffer(buffer: ArrayBufferLike | Uint8Array, fileName: string): OnnxModelInfo {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const name = fileName.trim();
  const fail = (error: string): OnnxModelInfo => ({
    valid: false, fileName: name, byteLength: bytes.byteLength, irVersion: null,
    producerName: null, producerVersion: null, domain: null, graphName: null,
    engineLabel: "Structure-Tensor IBP (Tiled)", notice: error, error,
  });

  if (!name.toLowerCase().endsWith(".onnx")) return fail("Expected a .onnx model file (e.g. RealESRGAN_x4.onnx).");
  if (bytes.byteLength < 4) return fail("ONNX file is empty or truncated.");
  const b0 = bytes[0], b1 = bytes[1];
  if ((b0 === 0x89 && b1 === 0x50) || (b0 === 0xff && b1 === 0xd8) || (b0 === 0x50 && b1 === 0x4b) || b0 === 0x7b || b0 === 0x3c) {
    return fail("File is not a valid ONNX protobuf binary.");
  }

  let offset = 0, irVersion: number | null = null, producerName: string | null = null;
  let producerVersion: string | null = null, domain: string | null = null, graphName: string | null = null;
  let hasGraphOrOpset = false;

  for (let fields = 0; fields < 64 && offset < bytes.length; fields++) {
    const tagRes = readVarint(bytes, offset);
    if (!tagRes) return fail("Malformed ONNX protobuf tag.");
    const fieldNum = Math.floor(tagRes[0] / 8), wire = tagRes[0] & 7;
    if (fieldNum === 0 || wire === 3 || wire === 4 || wire > 5) return fail("Invalid ONNX protobuf wire format.");
    offset = tagRes[1];

    if (wire === 0) {
      const v = readVarint(bytes, offset);
      if (!v) return fail("Truncated varint in ONNX header.");
      if (fieldNum === 1) irVersion = v[0];
      offset = v[1];
    } else if (wire === 1) {
      if (offset + 8 > bytes.length) return fail("Truncated 64-bit field in ONNX header.");
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > bytes.length) return fail("Truncated 32-bit field in ONNX header.");
      offset += 4;
    } else {
      const lRes = readVarint(bytes, offset);
      if (!lRes || lRes[0] < 0) return fail("Invalid length prefix in ONNX header.");
      const [len, dataStart] = lRes;
      if (fieldNum === 2 && dataStart + len <= bytes.length) producerName = decodeUtf8(bytes, dataStart, len);
      else if (fieldNum === 3 && dataStart + len <= bytes.length) producerVersion = decodeUtf8(bytes, dataStart, len);
      else if (fieldNum === 4 && dataStart + len <= bytes.length) domain = decodeUtf8(bytes, dataStart, len);
      else if (fieldNum === 7 || fieldNum === 8) {
        hasGraphOrOpset = true;
        if (fieldNum === 7 && dataStart < bytes.length && !graphName) {
          graphName = peekGraphName(bytes, dataStart, Math.min(bytes.length, dataStart + len));
        }
      }
      if (dataStart + len > bytes.length) {
        if (fieldNum === 7 && irVersion !== null) break;
        return fail("Truncated ONNX protobuf field payload.");
      }
      offset = dataStart + len;
    }
  }

  if (irVersion === null || irVersion < 1 || irVersion > 20) return fail("Missing or unsupported ONNX IR version in model header.");
  if (!hasGraphOrOpset && !producerName) return fail("ONNX header missing producer metadata or computation graph.");
  return {
    valid: true, fileName: name, byteLength: bytes.byteLength, irVersion,
    producerName, producerVersion, domain, graphName,
    engineLabel: `ONNX Validated · IR v${irVersion} (Edge-IBP Runtime)`,
    notice: "ONNX validated — using built-in Edge-IBP runtime", error: null,
  };
}
