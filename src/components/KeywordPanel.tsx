import React, { useMemo, useRef, useState } from "react";
import { Download, FileCode2, Tag, Upload, X as XIcon } from "lucide-react";
import {
  normalizeKeywordTag,
  normalizeKeywordsList,
} from "../types/darkknight";
import { useCatalog, useDevelop, useUi } from "../store/useDarkKnightStore";

const STORAGE_XMP_CACHE_KEY = "darkknight_xmp_cache_v1";

function hasCachedBrowserXmp(photoId: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(STORAGE_XMP_CACHE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return (
      (typeof parsed[photoId] === "string" && parsed[photoId].length > 0) ||
      (typeof parsed.__last__ === "string" && parsed.__last__.length > 0)
    );
  } catch {
    return false;
  }
}

export const KeywordPanel: React.FC = () => {
  const { isDesktop } = useUi();
  const {
    selectedPhoto,
    keywords: catalogKeywords,
    activeKeyword,
    addPhotoKeywords,
    removePhotoKeyword,
    setActiveKeyword,
  } = useCatalog();
  const { exportPhotoXmp, importPhotoXmp } = useDevelop();

  const [inputValue, setInputValue] = useState("");
  const [isFocused, setIsFocused] = useState(false);
  const [isWorkingXmp, setIsWorkingXmp] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const photoKeywords = useMemo(
    () => normalizeKeywordsList(selectedPhoto?.keywords),
    [selectedPhoto?.keywords]
  );

  const photoKeywordSet = useMemo(
    () => new Set(photoKeywords),
    [photoKeywords]
  );

  // Extract the active comma-delimited token for live autocomplete filtering
  const currentToken = useMemo(() => {
    const parts = inputValue.split(",");
    return normalizeKeywordTag(parts[parts.length - 1] ?? "");
  }, [inputValue]);

  const suggestions = useMemo(() => {
    if (!isFocused) return [];
    return catalogKeywords
      .filter((kw) => !photoKeywordSet.has(kw.name))
      .filter((kw) =>
        currentToken.length === 0 ? true : kw.name.includes(currentToken)
      )
      .slice(0, 6);
  }, [catalogKeywords, currentToken, isFocused, photoKeywordSet]);

  if (!selectedPhoto) return null;

  const commitInputKeywords = async () => {
    const tokens = inputValue
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    if (tokens.length === 0) return;
    setInputValue("");
    await addPhotoKeywords(tokens, selectedPhoto.id);
  };

  const handleSelectSuggestion = async (tag: string) => {
    const parts = inputValue.split(",");
    const preceding = parts
      .slice(0, -1)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    setInputValue("");
    await addPhotoKeywords([...preceding, tag], selectedPhoto.id);
  };

  const handleExportXmp = async () => {
    if (isWorkingXmp) return;
    setIsWorkingXmp(true);
    try {
      await exportPhotoXmp(selectedPhoto.id);
    } finally {
      setIsWorkingXmp(false);
    }
  };

  const handleImportXmpClick = async () => {
    if (isWorkingXmp) return;
    if (isDesktop || hasCachedBrowserXmp(selectedPhoto.id)) {
      setIsWorkingXmp(true);
      try {
        await importPhotoXmp(null, selectedPhoto.id);
      } finally {
        setIsWorkingXmp(false);
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleXmpFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setIsWorkingXmp(true);
    try {
      const xml = await file.text();
      await importPhotoXmp(xml, selectedPhoto.id);
    } finally {
      setIsWorkingXmp(false);
    }
  };

  return (
    <div className="panel-section" data-testid="panel-keywords">
      <div className="panel-section-header panel-section-header-row">
        <span className="keyword-header-title">
          <Tag size={11} />
          <span>Keywords</span>
        </span>
        {photoKeywords.length > 0 && (
          <span className="catalog-count tabular-nums">
            {photoKeywords.length}
          </span>
        )}
      </div>

      {photoKeywords.length > 0 ? (
        <div className="keyword-pills-wrap">
          {photoKeywords.map((tag) => {
            const isFiltered = activeKeyword === tag;
            return (
              <span
                key={tag}
                data-testid={`keyword-pill-${tag}`}
                className={`keyword-pill ${isFiltered ? "is-active" : ""}`}
              >
                <button
                  type="button"
                  className="keyword-pill-label"
                  onClick={() => setActiveKeyword(isFiltered ? null : tag)}
                  title={
                    isFiltered
                      ? `Clear "${tag}" filter`
                      : `Filter Library by "${tag}"`
                  }
                >
                  {tag}
                </button>
                <button
                  type="button"
                  data-testid={`btn-remove-keyword-${tag}`}
                  className="keyword-pill-remove"
                  onClick={(e) => {
                    e.stopPropagation();
                    void removePhotoKeyword(tag, selectedPhoto.id);
                  }}
                  title={`Remove keyword "${tag}"`}
                  aria-label={`Remove keyword ${tag}`}
                >
                  <XIcon size={10} />
                </button>
              </span>
            );
          })}
        </div>
      ) : (
        <p className="panel-muted keyword-empty-hint">
          No keywords attached yet.
        </p>
      )}

      <div className="keyword-input-wrap">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void commitInputKeywords();
          }}
        >
          <input
            type="text"
            data-testid="keyword-input"
            className="keyword-input"
            placeholder="Add keywords (comma or Enter)..."
            value={inputValue}
            onFocus={() => setIsFocused(true)}
            onBlur={() => setIsFocused(false)}
            onChange={(e) => setInputValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setInputValue("");
                (e.currentTarget as HTMLInputElement).blur();
              }
            }}
          />
        </form>

        {suggestions.length > 0 && (
          <div
            className="keyword-suggestions-menu"
            role="listbox"
            aria-label="Keyword suggestions"
          >
            {suggestions.map((kw) => (
              <button
                key={kw.id}
                type="button"
                data-testid={`keyword-suggestion-${kw.name}`}
                className="keyword-suggestion-item"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleSelectSuggestion(kw.name)}
              >
                <span className="truncate">{kw.name}</span>
                <span className="catalog-count tabular-nums">
                  {kw.photoCount}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="xmp-sidecar-section">
        <div className="xmp-sidecar-header">
          <FileCode2 size={11} />
          <span>XMP Sidecar</span>
        </div>
        <div className="xmp-sidecar-actions">
          <button
            type="button"
            data-testid="btn-export-xmp"
            className="dk-btn dk-btn-subtle dk-btn-sm xmp-action-btn"
            disabled={isWorkingXmp}
            onClick={() => void handleExportXmp()}
            title="Export Adobe-compatible .xmp sidecar (Rating, Label, Keywords, Develop Edits)"
          >
            <Download size={12} />
            <span>Export XMP</span>
          </button>
          <button
            type="button"
            data-testid="btn-import-xmp"
            className="dk-btn dk-btn-subtle dk-btn-sm xmp-action-btn"
            disabled={isWorkingXmp}
            onClick={() => void handleImportXmpClick()}
            title="Import .xmp sidecar to restore Rating, Label, Keywords & Develop Edits"
          >
            <Upload size={12} />
            <span>Import XMP</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".xmp,.xml"
            data-testid="xmp-file-input"
            className="sr-only-file-input"
            onChange={(e) => void handleXmpFileChange(e)}
            tabIndex={-1}
          />
        </div>
      </div>
    </div>
  );
};
