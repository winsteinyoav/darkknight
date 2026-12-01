export interface SourceAnalysisBuffer {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

type AnalysisProvider = () => SourceAnalysisBuffer | null;

let registeredPhotoId: string | null = null;
let registeredProvider: AnalysisProvider | null = null;

/**
 * Registers the active Develop renderer's cached `160x120` unmodified source
 * analysis buffer provider without storing pixel buffers in React state.
 */
export function registerSourceAnalysisProvider(
  photoId: string | null,
  provider: AnalysisProvider | null
): void {
  registeredPhotoId = photoId;
  registeredProvider = provider;
}

/**
 * Reads the cached unmodified 2D source analysis buffer for `photoId` (or the
 * currently loaded photo if `photoId` is omitted).
 */
export function getSourceAnalysisBuffer(
  photoId?: string | null
): SourceAnalysisBuffer | null {
  if (!registeredProvider) return null;
  if (photoId && registeredPhotoId && photoId !== registeredPhotoId) {
    return null;
  }
  try {
    return registeredProvider();
  } catch {
    return null;
  }
}

export function clearSourceAnalysisProvider(): void {
  registeredPhotoId = null;
  registeredProvider = null;
}
