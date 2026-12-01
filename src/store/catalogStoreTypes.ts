import {
  CollectionRecord,
  ColorLabel,
  CreateSmartCollectionInput,
  Flag,
  ImportFolderResult,
  KeywordRecord,
  ListPhotosFilter,
  PhotoMetadataPatch,
  PhotoRecord,
  SmartCollectionRecord,
  SuperResolutionOptions,
  SuperResolutionResult,
} from "../types/darkknight";
import { SelectionModifiers } from "./selectionHelpers";
import { hasMetadataFacetFilter } from "./catalogMetadataFacets";

export interface IptcMetadataLocal {
  title: string | null;
  caption: string | null;
  creator: string | null;
  copyright: string | null;
}

export interface PhotoStackFields {
  stackId?: string | null;
  stackOrder?: number;
}

export type PhotoWithStack = PhotoRecord & PhotoStackFields;

export interface ShiftCaptureTimeResultLocal {
  updatedCount: number;
  photos: PhotoRecord[];
}

export interface StackOperationResultLocal {
  stackId: string;
  count: number;
  photos: PhotoRecord[];
}

export interface AutoStackResultLocal {
  stacksCreated: number;
  photosStacked: number;
  photos: PhotoRecord[];
}

// --- Slice 3: Catalog State & Actions ---

export interface CatalogState {
  isLoading: boolean;
  allPhotos: PhotoRecord[];
  photos: PhotoRecord[];
  selectedPhotoId: string | null;
  selectedPhoto: PhotoRecord | null;
  filters: ListPhotosFilter;
  hasActiveFilters: boolean;
  collections: CollectionRecord[];
  activeCollectionId: string | null;
  selectedPhotoIds: string[];
  compareCandidateId: string | null;
  compareCandidatePhoto: PhotoRecord | null;
  keywords: KeywordRecord[];
  activeKeyword: string | null;
  smartCollections: SmartCollectionRecord[];
  activeSmartCollectionId: string | null;
  surveyPhotoIds: string[];
  expandedStackIds: Set<string>;
}

export interface CatalogActions {
  selectPhoto: (photoId: string | null, modifiers?: SelectionModifiers) => void;
  selectAllPhotos: () => void;
  clearMultiSelection: () => void;
  selectRelativePhoto: (delta: number) => void;
  setFilters: (patch: Partial<ListPhotosFilter>) => void;
  clearFilters: () => void;
  ensureThumbnail: (photoId: string) => void;
  ensurePreview: (photoId: string) => void;
  updateMetadata: (photoId: string, patch: PhotoMetadataPatch) => Promise<void>;
  setRating: (rating: number, photoId?: string) => Promise<void>;
  setFlag: (flag: Flag, photoId?: string) => Promise<void>;
  toggleColorLabel: (label: ColorLabel, photoId?: string) => Promise<void>;
  setColorLabel: (label: ColorLabel, photoId?: string) => Promise<void>;
  importFolderFlow: () => Promise<void>;
  importBrowserFiles: (
    files: File[] | FileList
  ) => Promise<ImportFolderResult | null>;
  loadDemoGallery: () => Promise<void>;
  confirmRemovePhoto: () => Promise<void>;
  createVirtualCopy: (
    photoId?: string,
    copyName?: string | null
  ) => Promise<PhotoRecord | null>;
  createCollection: (name: string) => Promise<CollectionRecord | null>;
  deleteCollection: (collectionId: string) => Promise<boolean>;
  addSelectedToCollection: (
    collectionId: string,
    photoIds?: string[]
  ) => Promise<CollectionRecord | null>;
  removePhotoFromCollection: (
    collectionId: string,
    photoIds: string[]
  ) => Promise<CollectionRecord | null>;
  setActiveCollection: (collectionId: string | null) => void;
  enterCompareView: () => void;
  cycleCompareCandidate: (delta: number) => void;
  swapComparePhotos: () => void;
  makeCandidateSelect: () => void;
  addPhotoKeywords: (
    keywords: string[],
    photoId?: string
  ) => Promise<PhotoRecord | null>;
  removePhotoKeyword: (
    keyword: string,
    photoId?: string
  ) => Promise<PhotoRecord | null>;
  setActiveKeyword: (keyword: string | null) => void;
  createSmartCollection: (
    input: CreateSmartCollectionInput
  ) => Promise<SmartCollectionRecord | null>;
  deleteSmartCollection: (smartCollectionId: string) => Promise<boolean>;
  setActiveSmartCollection: (smartCollectionId: string | null) => void;
  enterSurveyView: () => void;
  dismissFromSurvey: (photoId: string) => void;
  enhancePhotoSuperRes: (
    options: SuperResolutionOptions,
    photoId?: string
  ) => Promise<SuperResolutionResult | null>;
  updatePhotoIptcBatch: (
    photoIds: string[],
    iptc: IptcMetadataLocal
  ) => Promise<PhotoRecord[]>;
  shiftCaptureTimeBatch: (
    photoIds: string[],
    offsetSeconds: number
  ) => Promise<ShiftCaptureTimeResultLocal | null>;
  toggleStackExpanded: (stackId: string) => void;
  stackSelectedPhotos: (
    photoIds?: string[]
  ) => Promise<StackOperationResultLocal | null>;
  unstackPhotos: (
    stackId: string
  ) => Promise<StackOperationResultLocal | null>;
  toggleStackSelected: () => Promise<void>;
  promoteToTopOfStack: (photoId: string) => Promise<void>;
  autoStackByCaptureTime: (
    thresholdSeconds?: number
  ) => Promise<AutoStackResultLocal | null>;
  mergeHdrSelected: () => Promise<PhotoRecord | null>;
}

export type CatalogContextValue = CatalogState & CatalogActions;

export const INITIAL_FILTERS: ListPhotosFilter = {
  flag: "all",
  minRating: 0,
  colorLabel: "all",
  searchQuery: "",
  folderPath: null,
  collectionId: null,
  keyword: null,
  smartCollectionId: null,
};

export function checkHasActiveFilters(f: ListPhotosFilter): boolean {
  return Boolean(
    (f.flag && f.flag !== "all") ||
      (f.minRating != null && f.minRating > 0) ||
      (f.colorLabel && f.colorLabel !== "all") ||
      (f.searchQuery && f.searchQuery.trim().length > 0) ||
      (f.folderPath && f.folderPath.length > 0) ||
      (f.collectionId && f.collectionId.length > 0) ||
      (f.keyword && f.keyword.trim().length > 0) ||
      (f.smartCollectionId && f.smartCollectionId.length > 0) ||
      hasMetadataFacetFilter(f)
  );
}
