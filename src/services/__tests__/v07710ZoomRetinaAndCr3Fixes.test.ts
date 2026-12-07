import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  canUseRetinaTileForEdits,
  computeRetinaTileGeometry,
} from "../../components/ZoomRetinaTileOverlay";
import {
  buildMinimalJpeg,
  extractCr3FullJpegTrackLocation,
} from "../../engine/cr3Parser";
import { DEFAULT_EDIT_SETTINGS, type PhotoRecord } from "../../types/darkknight";
import { readJpegExifOrientation } from "../backend/browserCr3Import";
import {
  clearFullResZoomCache,
  resolveBrowserFullResZoomPreview,
} from "../backend/browserFullResZoom";
import type { BrowserBackendState } from "../backend/browserState";
import {
  getValidGoogleAccessToken,
  resetGoogleWebAuthForTests,
  setGoogleAccessTokenInRam,
} from "../googleWebAuth";
import { sanitizePhotoRecord } from "../../store/storageGuard";

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function buildCr3WithFullJpegTrack(params: {
  jpegBytes: Uint8Array;
  width: number;
  height: number;
  declaredMoovExtraBytes?: number;
}): Uint8Array {
  const ftyp = box("ftyp", new Uint8Array([0x63, 0x72, 0x78, 0x20, 0, 0, 0, 1, 0x63, 0x72, 0x78, 0x20]));
  const crawPayload = new Uint8Array(40);
  const cv = new DataView(crawPayload.buffer);
  cv.setUint16(24, params.width, false);
  cv.setUint16(26, params.height, false);
  const craw = box("CRAW", crawPayload);
  const stsdHead = new Uint8Array(8);
  new DataView(stsdHead.buffer).setUint32(4, 1, false);
  const stsd = box("stsd", concatBytes(stsdHead, craw));

  const stszBuf = new Uint8Array(16);
  const szv = new DataView(stszBuf.buffer);
  szv.setUint32(4, 0, false);
  szv.setUint32(8, 1, false);
  szv.setUint32(12, params.jpegBytes.length, false);
  const stsz = box("stsz", stszBuf);

  const buildStbl = (offset: number) => {
    const co64Buf = new Uint8Array(16);
    const cov = new DataView(co64Buf.buffer);
    cov.setUint32(4, 1, false);
    cov.setUint32(8, Math.floor(offset / 0x100000000), false);
    cov.setUint32(12, offset >>> 0, false);
    const co64 = box("co64", co64Buf);
    return box("stbl", concatBytes(stsd, stsz, co64));
  };

  const dummyMoov = box("moov", box("trak", box("mdia", box("minf", buildStbl(0)))));
  const jpegOffset = ftyp.length + dummyMoov.length + 8;
  const realMoov = box("moov", box("trak", box("mdia", box("minf", buildStbl(jpegOffset)))));
  if (params.declaredMoovExtraBytes && params.declaredMoovExtraBytes > 0) {
    // Inflate declared moov size past buffer length to simulate truncated Range prefix!
    const mv = new DataView(realMoov.buffer);
    mv.setUint32(0, realMoov.length + params.declaredMoovExtraBytes, false);
  }
  const mdat = box("mdat", params.jpegBytes);
  return concatBytes(ftyp, realMoov, mdat);
}

describe("v0.77.10: Retina tile look/crop support, truncated CR3 moov, portrait CR3 orientation & Drive 401 handling", () => {
  beforeEach(() => {
    clearFullResZoomCache();
    resetGoogleWebAuthForTests();
  });

  it("enables Retina tile for Filmic/B&W vignette looks and cropped photos", () => {
    expect(canUseRetinaTileForEdits({ ...DEFAULT_EDIT_SETTINGS, vignette: -16 }, false)).toBe(true);
    expect(
      canUseRetinaTileForEdits(
        { ...DEFAULT_EDIT_SETTINGS, cropX: 0.1, cropY: 0.1, cropW: 0.7, cropH: 0.7 },
        false
      )
    ).toBe(true);

    const geom = computeRetinaTileGeometry({
      viewport: { width: 390, height: 737 },
      fitted: { width: 378, height: 252 },
      scale: 16,
      pan: { x: 0, y: 0 },
      natW: 6000,
      natH: 4000,
      crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
    });
    expect(geom).not.toBeNull();
    // Centered inside 50% crop -> source window stays tightly inside [1500..4500, 1000..3000]
    expect(geom!.sx).toBeGreaterThan(2800);
    expect(geom!.sx + geom!.sw).toBeLessThan(3200);
    expect(geom!.sw).toBeCloseTo(193.45, 1);
  });

  it("extracts trak[0] full-res JPEG even when top-level moov is truncated at tail of Range buffer", () => {
    const bareJpeg = buildMinimalJpeg(6000, 4000);
    // Pad to >50KB so it passes minimum full-res JPEG size check
    const padded = concatBytes(bareJpeg.subarray(0, bareJpeg.length - 2), new Uint8Array(60_000), bareJpeg.subarray(bareJpeg.length - 2));
    const truncatedHeader = buildCr3WithFullJpegTrack({
      jpegBytes: padded,
      width: 6000,
      height: 4000,
      declaredMoovExtraBytes: 900_000,
    });
    const loc = extractCr3FullJpegTrackLocation(truncatedHeader);
    expect(loc).not.toBeNull();
    expect(loc!.width).toBe(6000);
    expect(loc!.height).toBe(4000);
    expect(loc!.size).toBe(padded.length);
  });

  it("surfaces needs_google_auth and invalidates stale token when Drive Range fetch returns HTTP 401", async () => {
    setGoogleAccessTokenInRam("ya29.expired-token", 3600);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch;

    const photo: PhotoRecord = {
      id: "cr3-401",
      fileName: "IMG_9001.CR3",
      filePath: "browser://cr3-401/IMG_9001.CR3",
      folderPath: "Google Drive",
      sourceUid: "gdrive:1234567890abcdef",
      width: 6000,
      height: 4000,
      fileSize: 32_000_000,
      format: "cr3",
      capturedAt: "2026-10-01T10:00:00Z",
      importedAt: "2026-10-01T10:01:00Z",
      rating: 0,
      flag: "none",
      colorLabel: "none",
      keywords: [],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: null,
      edits: { ...DEFAULT_EDIT_SETTINGS },
      exif: { cameraMake: "Canon", cameraModel: "EOS R6", lens: null, iso: 400, shutterSpeed: "1/500s", aperture: 2.8, focalLength: 50 },
    };
    const fakeState = {
      catalog: [photo],
      getImportedMediaAsync: vi.fn(async () => ({
        thumbnailDataUrl: "data:image/jpeg;base64,AA==",
        previewDataUrl: "data:image/jpeg;base64,AA==",
        width: 1620,
        height: 1080,
        mimeType: "image/jpeg",
        orientation: 1,
      })),
      persist: vi.fn(),
    } as unknown as BrowserBackendState;

    try {
      const res = await resolveBrowserFullResZoomPreview(fakeState, photo);
      expect(res?.fullResStatus).toBe("needs_google_auth");
      expect(getValidGoogleAccessToken()).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("losslessly injects EXIF APP1 Orientation=6 onto bare portrait Canon CR3 trak[0] full-res JPEG", async () => {
    setGoogleAccessTokenInRam("ya29.valid-portrait-token", 3600);
    const bareJpeg = buildMinimalJpeg(6000, 4000);
    const paddedJpeg = concatBytes(bareJpeg.subarray(0, bareJpeg.length - 2), new Uint8Array(60_000), bareJpeg.subarray(bareJpeg.length - 2));
    const fullCr3 = buildCr3WithFullJpegTrack({
      jpegBytes: paddedJpeg,
      width: 6000,
      height: 4000,
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
      const m = range.match(/bytes=(\d+)-(\d+)/);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(fullCr3.length - 1, Number(m[2]));
        const copy = new Uint8Array(end - start + 1);
        copy.set(fullCr3.subarray(start, end + 1));
        return new Response(copy.buffer, { status: 206 });
      }
      const copyAll = new Uint8Array(fullCr3.length);
      copyAll.set(fullCr3);
      return new Response(copyAll.buffer, { status: 200 });
    }) as unknown as typeof fetch;

    const photo: PhotoRecord = {
      id: "cr3-portrait",
      fileName: "IMG_9002.CR3",
      filePath: "browser://cr3-portrait/IMG_9002.CR3",
      folderPath: "Google Drive",
      sourceUid: "gdrive:abcdef1234567890",
      width: 4000,
      height: 6000,
      fileSize: 32_000_000,
      format: "cr3",
      capturedAt: "2026-10-01T10:00:00Z",
      importedAt: "2026-10-01T10:01:00Z",
      rating: 0,
      flag: "none",
      colorLabel: "none",
      keywords: [],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: null,
      edits: { ...DEFAULT_EDIT_SETTINGS },
      exif: { cameraMake: "Canon", cameraModel: "EOS R6", lens: null, iso: 200, shutterSpeed: "1/500s", aperture: 2.8, focalLength: 50 },
    };
    const fakeState = {
      catalog: [photo],
      getImportedMediaAsync: vi.fn(async () => ({
        thumbnailDataUrl: "data:image/jpeg;base64,AA==",
        previewDataUrl: "data:image/jpeg;base64,AA==",
        width: 1080,
        height: 1620,
        mimeType: "image/jpeg",
        orientation: 6,
      })),
      persist: vi.fn(),
    } as unknown as BrowserBackendState;

    try {
      const res = await resolveBrowserFullResZoomPreview(fakeState, photo);
      expect(res?.fullResStatus).toBe("ready");
      expect(res?.width).toBe(4000);
      expect(res?.height).toBe(6000);
      expect(res?.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
      const b64 = res!.dataUrl.slice("data:image/jpeg;base64,".length);
      const bin = atob(b64);
      const outBytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) outBytes[i] = bin.charCodeAt(i);
      expect(readJpegExifOrientation(outBytes)).toBe(6);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("preserves sourceUid and remoteRawPending in sanitizePhotoRecord across reloads", () => {
    const rawPhoto: PhotoRecord = {
      id: "reload-drive-1",
      fileName: "IMG_5555.CR3",
      filePath: "browser://reload-drive-1/IMG_5555.CR3",
      folderPath: "Google Drive",
      sourceUid: "gdrive:driveFileId987654321",
      remoteRawPending: true,
      width: 6000,
      height: 4000,
      fileSize: 28_000_000,
      format: "cr3",
      capturedAt: "2026-10-01T10:00:00Z",
      importedAt: "2026-10-01T10:01:00Z",
      rating: 0,
      flag: "none",
      colorLabel: "none",
      keywords: [],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: null,
      edits: { ...DEFAULT_EDIT_SETTINGS },
      exif: { cameraMake: "Canon", cameraModel: "EOS R6", lens: null, iso: 400, shutterSpeed: "1/500s", aperture: 2.8, focalLength: 50 },
    };
    const sanitized = sanitizePhotoRecord(rawPhoto);
    expect(sanitized.sourceUid).toBe("gdrive:driveFileId987654321");
    expect(sanitized.remoteRawPending).toBe(true);
  });

  it("self-heals missing sourceUid for existing Google Drive photos on zoom (Sign in for HD when signed out, auto-relink + 6000px HD when signed in)", async () => {
    const bareJpeg = buildMinimalJpeg(6000, 4000);
    const paddedJpeg = concatBytes(
      bareJpeg.subarray(0, bareJpeg.length - 2),
      new Uint8Array(60_000),
      bareJpeg.subarray(bareJpeg.length - 2)
    );
    const fullCr3 = buildCr3WithFullJpegTrack({
      jpegBytes: paddedJpeg,
      width: 6000,
      height: 4000,
    });

    const unlinkedPhoto1: PhotoRecord = {
      id: "legacy-drv-1",
      fileName: "IMG_7001.CR3",
      filePath: "browser://legacy-drv-1/IMG_7001.CR3",
      folderPath: "Google Drive",
      width: 6000,
      height: 4000,
      fileSize: fullCr3.length,
      format: "cr3",
      capturedAt: "2026-10-01T10:00:00Z",
      importedAt: "2026-10-01T10:01:00Z",
      rating: 0,
      flag: "none",
      colorLabel: "none",
      keywords: [],
      isVirtualCopy: false,
      parentPhotoId: null,
      copyName: null,
      stackId: null,
      edits: { ...DEFAULT_EDIT_SETTINGS },
      exif: { cameraMake: "Canon", cameraModel: "EOS R6", lens: null, iso: 400, shutterSpeed: "1/500s", aperture: 2.8, focalLength: 50 },
    };
    const unlinkedPhoto2: PhotoRecord = {
      ...unlinkedPhoto1,
      id: "legacy-drv-2",
      fileName: "IMG_7002.CR3",
      filePath: "browser://legacy-drv-2/IMG_7002.CR3",
    };

    const persistMock = vi.fn();
    const fakeState = {
      catalog: [unlinkedPhoto1, unlinkedPhoto2],
      getImportedMediaAsync: vi.fn(async () => ({
        thumbnailDataUrl: "data:image/jpeg;base64,AA==",
        previewDataUrl: "data:image/jpeg;base64,AA==",
        width: 1620,
        height: 1080,
        mimeType: "image/jpeg",
        orientation: 1,
      })),
      persist: persistMock,
    } as unknown as BrowserBackendState;

    // 1. When signed out, an unlinked Google Drive photo MUST prompt Sign in for HD (never silent null!)
    const signedOutRes = await resolveBrowserFullResZoomPreview(fakeState, unlinkedPhoto1);
    expect(signedOutRes?.fullResStatus).toBe("needs_google_auth");

    // 2. Once signed in, it relinks ALL Drive photos in 1 listing call and immediately hydrates 6000x4000 HD!
    setGoogleAccessTokenInRam("ya29.relink-token", 3600);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const decodedUrl = decodeURIComponent(url);
      if (decodedUrl.includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return new Response(JSON.stringify({ files: [{ id: "folder-canon" }] }), { status: 200 });
      }
      if (url.includes("/files?q=")) {
        return new Response(
          JSON.stringify({
            files: [
              { id: "driveIdFor7001xxxx", name: "IMG_7001.CR3", mimeType: "image/x-canon-cr3", size: String(fullCr3.length) },
              { id: "driveIdFor7002xxxx", name: "IMG_7002.CR3", mimeType: "image/x-canon-cr3", size: String(fullCr3.length) },
            ],
          }),
          { status: 200 }
        );
      }
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
      const m = range.match(/bytes=(\d+)-(\d+)/);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(fullCr3.length - 1, Number(m[2]));
        const copy = new Uint8Array(end - start + 1);
        copy.set(fullCr3.subarray(start, end + 1));
        return new Response(copy.buffer, { status: 206 });
      }
      const copyAll = new Uint8Array(fullCr3.length);
      copyAll.set(fullCr3);
      return new Response(copyAll.buffer, { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const res = await resolveBrowserFullResZoomPreview(fakeState, unlinkedPhoto1);
      expect(res?.fullResStatus).toBe("ready");
      expect(res?.width).toBe(6000);
      expect(res?.height).toBe(4000);
      expect(unlinkedPhoto1.sourceUid).toBe("gdrive:driveIdFor7001xxxx");
      expect(unlinkedPhoto2.sourceUid).toBe("gdrive:driveIdFor7002xxxx");
      expect(persistMock).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
