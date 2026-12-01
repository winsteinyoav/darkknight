/**
 * DarkKnight Studio — Dual-Mode Backend Barrel (ARCH-015)
 *
 * Re-exports 100% of public backend interfaces, factories, XMP/smart-collection
 * helpers, and Tauri desktop IPC adapters from `src/services/backend/*`.
 */
export {
  BUILTIN_SMART_COLLECTIONS,
  BUILTIN_SMART_COLLECTION_IDS,
  createBrowserBackend,
  createTauriBackend,
  evaluateSmartCollection,
  evaluateSmartCollectionRule,
  fallbackParseCr3Buffer,
  formatBatchExportFilename,
  getBackend,
  getRegisteredSuperResRunner,
  isDesktopRuntime,
  parseCr3BytesForBrowser,
  parseXmpSidecar,
  registerCloseFlushListener,
  registerCr3Parser,
  registerSuperResRunner,
  resolveDesktopImageResponse,
  serializePhotoToXmp,
} from "./backend/index";
export type {
  BackendService,
  BrowserBackendOptions,
  BrowserCr3ParseResult,
  Cr3BufferParserFn,
  ParsedXmpSidecar,
  SuperResRunnerFn,
  SuperResRunnerOutput,
  TauriImageDataResponse,
} from "./backend/index";
