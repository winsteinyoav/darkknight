import { parseCr3Buffer } from "../../engine/cr3Parser";
import { upscaleImageRgba } from "../../engine/superResEngine";
import { createBrowserCatalogMethods, formatBatchExportFilename } from "./browserCatalog";
import {
  BrowserCr3ParseResult,
  Cr3BufferParserFn,
  fallbackParseCr3Buffer,
  parseCr3BytesForBrowser,
  registerCr3Parser,
} from "./browserCr3Import";
import {
  SuperResRunnerFn,
  SuperResRunnerOutput,
  getRegisteredSuperResRunner,
  registerSuperResRunner,
} from "./browserSuperRes";
import { createBrowserBackendState } from "./browserState";
import { createBrowserStudioMethods } from "./browserStudio";
import { createBrowserCloudMethods } from "./cloudMethods";
import {
  BUILTIN_SMART_COLLECTIONS,
  BUILTIN_SMART_COLLECTION_IDS,
  ParsedXmpSidecar,
  evaluateSmartCollection,
  evaluateSmartCollectionRule,
  parseXmpSidecar,
  serializePhotoToXmp,
} from "./browserXmp";
import {
  createTauriClient,
  registerCloseFlushListener,
  resolveDesktopImageResponse,
} from "./tauriClient";
import {
  BackendService,
  BrowserBackendOptions,
  TauriImageDataResponse,
  detectTauriRuntime,
  isDesktopRuntime,
} from "./types";

export type {
  BackendService,
  BrowserBackendOptions,
  BrowserCr3ParseResult,
  Cr3BufferParserFn,
  ParsedXmpSidecar,
  SuperResRunnerFn,
  SuperResRunnerOutput,
  TauriImageDataResponse,
};

export {
  BUILTIN_SMART_COLLECTIONS,
  BUILTIN_SMART_COLLECTION_IDS,
  evaluateSmartCollection,
  evaluateSmartCollectionRule,
  fallbackParseCr3Buffer,
  formatBatchExportFilename,
  getRegisteredSuperResRunner,
  isDesktopRuntime,
  parseCr3BytesForBrowser,
  parseXmpSidecar,
  registerCloseFlushListener,
  registerCr3Parser,
  registerSuperResRunner,
  resolveDesktopImageResponse,
  serializePhotoToXmp,
};

registerCr3Parser((bytes) => parseCr3Buffer(bytes));
registerSuperResRunner((srcRgba, width, height, options) => {
  const result = upscaleImageRgba(srcRgba, width, height, options, 3200);
  return {
    rgba: result.rgba,
    width: result.width,
    height: result.height,
    engineUsed: result.engineUsed,
  };
});

export function createBrowserBackend(
  options?: BrowserBackendOptions
): BackendService {
  const state = createBrowserBackendState(options);
  return {
    ...createBrowserCatalogMethods(state),
    ...createBrowserStudioMethods(state),
    ...createBrowserCloudMethods(state),
  };
}

export function createTauriBackend(): BackendService {
  return createTauriClient(createBrowserBackend);
}

let singletonBackend: BackendService | null = null;

export function getBackend(): BackendService {
  if (!singletonBackend) {
    singletonBackend = detectTauriRuntime()
      ? createTauriBackend()
      : createBrowserBackend();
  }
  return singletonBackend;
}
