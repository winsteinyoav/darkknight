import React, { useCallback, useMemo, useRef, useState } from "react";
import {
  ChevronDown, ChevronRight, Download, Plus, Search, Sparkles, Star, Trash2, Upload, X,
} from "lucide-react";
import { PresetRecord, areEditsEqual } from "../types/darkknight";
import { safeReadJson, safeWriteJson } from "../store/storageGuard";
import {
  CreateUserPresetOptions,
  mergePresetEditsWithLocal,
} from "../store/developWorkflowActions";
import { useDevelop } from "../store/useDarkKnightStore";
import { PrecisionSlider } from "./PrecisionSlider";

export const PRESET_FAVORITES_STORAGE_KEY = "dk_preset_favorites_v1";

type PresetCategoryKey = "favorites" | "color-film" | "monochrome" | "user";

interface PresetCategoryGroup {
  key: PresetCategoryKey;
  label: string;
  items: PresetRecord[];
}

export function isValidPresetFavorites(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string" && item.trim().length > 0);
}

function getSafeLocalStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function loadPresetFavorites(): string[] {
  const result = safeReadJson<string[]>(
    getSafeLocalStorage(), PRESET_FAVORITES_STORAGE_KEY, isValidPresetFavorites, []
  );
  return Array.from(new Set(result.value));
}

function isMonochromePreset(preset: PresetRecord): boolean {
  const cat = (preset.category || "").toLowerCase();
  return (
    cat === "b&w" || cat === "monochrome" || cat === "bw" ||
    preset.edits.saturation <= -99 || preset.edits.cameraProfile === "monochrome"
  );
}

export const PresetsSidebarPanel: React.FC = () => {
  const {
    selectedPhoto, presets, activePresetId, presetAmount, setPreviewEdits, applyPreset,
    setPresetAmount, commitSliderEdit, exportPresetFile, importPresetFile, createUserPreset,
    deleteUserPreset,
  } = useDevelop();

  const [presetsOpen, setPresetsOpen] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [favoriteIds, setFavoriteIds] = useState<string[]>(() => loadPresetFavorites());
  const [collapsedGroups, setCollapsedGroups] = useState<Partial<Record<PresetCategoryKey, boolean>>>({});
  const [creatingPreset, setCreatingPreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [includeCropTransform, setIncludeCropTransform] = useState(false);
  const [includeMasks, setIncludeMasks] = useState(false);
  const [includeSpots, setIncludeSpots] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false);
  const importPresetInputRef = useRef<HTMLInputElement | null>(null);

  const favoriteSet = useMemo(() => new Set(favoriteIds), [favoriteIds]);
  const trimmedQuery = searchQuery.trim().toLowerCase();

  const toggleFavorite = useCallback((presetId: string) => {
    setFavoriteIds((prev) => {
      const next = prev.includes(presetId) ? prev.filter((id) => id !== presetId) : [...prev, presetId];
      safeWriteJson(getSafeLocalStorage(), PRESET_FAVORITES_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const toggleGroupCollapsed = useCallback((key: PresetCategoryKey) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleImportPresetChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void importPresetFile(file);
    e.target.value = "";
  };

  const handleOpenCreatePreset = (e: React.MouseEvent) => {
    e.stopPropagation();
    setPresetsOpen(true);
    setPresetName("");
    setIncludeCropTransform(false);
    setIncludeMasks(false);
    setIncludeSpots(false);
    setCreatingPreset(true);
  };

  const handleSavePreset = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = presetName.trim();
    if (!trimmed || savingPreset) return;
    setSavingPreset(true);
    try {
      const createWithOpts = createUserPreset as (
        name: string,
        options?: CreateUserPresetOptions
      ) => Promise<PresetRecord | null>;
      const created = await createWithOpts(trimmed, {
        includeCropTransform,
        includeMasks,
        includeSpots,
      });
      if (created) {
        setPresetName("");
        setCreatingPreset(false);
      }
    } finally {
      setSavingPreset(false);
    }
  };

  // Starred presets move to Favorites and return to their base category when unstarred
  // so every preset-item-{id} and btn-favorite-preset-{id} appears at most once in the DOM.
  const categoryGroups = useMemo<PresetCategoryGroup[]>(() => {
    const matched = trimmedQuery
      ? presets.filter(
          (p) => p.name.toLowerCase().includes(trimmedQuery) || p.category.toLowerCase().includes(trimmedQuery)
        )
      : presets;
    const favorites: PresetRecord[] = [];
    const colorFilm: PresetRecord[] = [];
    const monochrome: PresetRecord[] = [];
    const user: PresetRecord[] = [];
    for (const preset of matched) {
      if (favoriteSet.has(preset.id)) favorites.push(preset);
      else if (!preset.isBuiltin) user.push(preset);
      else if (isMonochromePreset(preset)) monochrome.push(preset);
      else colorFilm.push(preset);
    }
    const groups: PresetCategoryGroup[] = [];
    if (favorites.length > 0) groups.push({ key: "favorites", label: "Favorites", items: favorites });
    if (colorFilm.length > 0) groups.push({ key: "color-film", label: "Color & Film", items: colorFilm });
    if (monochrome.length > 0) groups.push({ key: "monochrome", label: "Monochrome", items: monochrome });
    if (user.length > 0) groups.push({ key: "user", label: "User", items: user });
    return groups;
  }, [favoriteSet, presets, trimmedQuery]);

  const resetAmount = () => {
    setPresetAmount(100);
    commitSliderEdit();
  };

  return (
    <section className="accordion-section" data-testid="panel-presets">
      <div
        className="accordion-header"
        onClick={() => setPresetsOpen((o) => !o)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setPresetsOpen((o) => !o);
          }
        }}
      >
        <span className="accordion-title">
          {presetsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Sparkles size={12} className="accordion-icon" />
          <span>Presets</span>
        </span>
        <div className="preset-header-actions" onClick={(e) => e.stopPropagation()}>
          <input
            ref={importPresetInputRef} type="file" accept=".dkpreset,.json,application/json"
            style={{ display: "none" }} onChange={handleImportPresetChange}
          />
          <button
            type="button" data-testid="btn-import-preset" className="accordion-action-btn"
            onClick={() => importPresetInputRef.current?.click()}
            title="Import .dkpreset JSON file" aria-label="Import .dkpreset"
          >
            <Upload size={12} />
          </button>
          <button
            type="button" data-testid="btn-create-preset" className="accordion-action-btn"
            disabled={!selectedPhoto} onClick={handleOpenCreatePreset}
            title="Create Custom Preset from current edits" aria-label="Create Custom Preset"
          >
            <Plus size={13} />
          </button>
        </div>
      </div>

      {presetsOpen && (
        <div className="accordion-body" onMouseLeave={() => setPreviewEdits(null)}>
          <div className="preset-search-box">
            <Search size={11} className="preset-search-icon" aria-hidden="true" />
            <input
              type="text" data-testid="input-preset-search" className="preset-search-input"
              placeholder="Search presets..." aria-label="Search presets"
              value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery.length > 0 && (
              <button
                type="button" data-testid="btn-clear-preset-search" className="preset-search-clear"
                onClick={() => setSearchQuery("")} title="Clear preset search" aria-label="Clear preset search"
              >
                <X size={11} />
              </button>
            )}
          </div>

          {activePresetId && selectedPhoto && (
            <div className="preset-amount-box">
              <PrecisionSlider
                id="dk-slider-preset-amount"
                sliderKey="preset-amount"
                label="Amount"
                value={presetAmount}
                min={0}
                max={200}
                step={1}
                defaultValue={100}
                formatValue={(v) => `${Math.round(v)}%`}
                labelTitle="Double-click to reset preset strength to 100%"
                sliderTitle="Preset Amount (0% to 200%, Hold Shift for fine precision)"
                onChange={(v) => setPresetAmount(v)}
                onCommit={() => commitSliderEdit()}
                onReset={resetAmount}
              />
            </div>
          )}

          {creatingPreset && (
            <form className="inline-create-form" onSubmit={(e) => void handleSavePreset(e)}>
              <input
                type="text" data-testid="preset-name-input" className="inline-create-input"
                placeholder="Preset name..." maxLength={64} value={presetName}
                onChange={(e) => setPresetName(e.target.value)} autoFocus
              />
              <div className="preset-save-local-opts" data-testid="preset-save-local-options">
                <label className="preset-save-opt">
                  <input
                    type="checkbox"
                    data-testid="preset-include-crop"
                    checked={includeCropTransform}
                    onChange={(e) => setIncludeCropTransform(e.target.checked)}
                  />
                  <span>Crop</span>
                </label>
                <label className="preset-save-opt">
                  <input
                    type="checkbox"
                    data-testid="preset-include-masks"
                    checked={includeMasks}
                    onChange={(e) => setIncludeMasks(e.target.checked)}
                  />
                  <span>Masks</span>
                </label>
                <label className="preset-save-opt">
                  <input
                    type="checkbox"
                    data-testid="preset-include-spots"
                    checked={includeSpots}
                    onChange={(e) => setIncludeSpots(e.target.checked)}
                  />
                  <span>Spots</span>
                </label>
              </div>
              <div className="inline-create-actions">
                <button type="submit" data-testid="btn-save-preset" className="dk-btn dk-btn-primary dk-btn-xs" disabled={!presetName.trim() || savingPreset}>
                  Save
                </button>
                <button type="button" className="dk-btn dk-btn-ghost dk-btn-xs" onClick={() => setCreatingPreset(false)} aria-label="Cancel preset creation">
                  <X size={12} />
                </button>
              </div>
            </form>
          )}

          {categoryGroups.length === 0 ? (
            <div className="sidebar-empty-hint">
              {trimmedQuery ? `No presets match "${searchQuery.trim()}"` : "No presets available"}
            </div>
          ) : (
            categoryGroups.map((group) => {
              const isCollapsed = !trimmedQuery && Boolean(collapsedGroups[group.key]);
              return (
                <div key={group.key} className="preset-group" data-testid={`preset-category-${group.key}`}>
                  <button
                    type="button" className="preset-category-header"
                    aria-expanded={!isCollapsed} onClick={() => toggleGroupCollapsed(group.key)}
                  >
                    <span className="preset-category-title">
                      {isCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                      {group.key === "favorites" && <Star size={10} fill="currentColor" className="preset-category-star" />}
                      <span>{group.label}</span>
                    </span>
                    <span className="preset-category-count tabular-nums">{group.items.length}</span>
                  </button>

                  {!isCollapsed &&
                    group.items.map((preset) => {
                      const isFav = favoriteSet.has(preset.id);
                      const isActive =
                        activePresetId === preset.id ||
                        (selectedPhoto != null &&
                          areEditsEqual(
                            selectedPhoto.edits,
                            mergePresetEditsWithLocal(selectedPhoto.edits, preset.edits)
                          ));
                      return (
                        <div
                          key={preset.id}
                          data-testid={`preset-item-${preset.id}`}
                          className={`sidebar-list-row preset-row ${isActive ? "is-active" : ""}`}
                          onMouseEnter={() => {
                            if (selectedPhoto) {
                              setPreviewEdits(mergePresetEditsWithLocal(selectedPhoto.edits, preset.edits));
                            }
                          }}
                          onMouseLeave={() => setPreviewEdits(null)}
                          onClick={() => { if (selectedPhoto) applyPreset(preset); }}
                          role="button" tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.target === e.currentTarget && e.key === "Enter" && selectedPhoto) {
                              applyPreset(preset);
                            }
                          }}
                        >
                          <button
                            type="button"
                            data-testid={`btn-favorite-preset-${preset.id}`}
                            className={`preset-favorite-btn ${isFav ? "is-favorited" : ""}`}
                            aria-pressed={isFav ? "true" : "false"}
                            aria-label={isFav ? `Remove ${preset.name} from favorites` : `Add ${preset.name} to favorites`}
                            title={isFav ? "Remove from Favorites" : "Pin to Favorites"}
                            onClick={(e) => { e.stopPropagation(); toggleFavorite(preset.id); }}
                          >
                            <Star size={11} fill={isFav ? "currentColor" : "none"} />
                          </button>
                          <span className="sidebar-row-label truncate" title={preset.name}>{preset.name}</span>
                          <div className="preset-row-actions">
                            {preset.isBuiltin && <span className="preset-category-tag">{preset.category}</span>}
                            <button
                              type="button" data-testid={`btn-export-preset-${preset.id}`} className="row-export-btn"
                              title={`Export "${preset.name}" as .dkpreset`} aria-label={`Export preset ${preset.name}`}
                              onClick={(e) => { e.stopPropagation(); exportPresetFile(preset.id); }}
                            >
                              <Download size={11} />
                            </button>
                            {!preset.isBuiltin && (
                              <button
                                type="button" data-testid={`btn-delete-preset-${preset.id}`} className="row-delete-btn"
                                title={`Delete preset "${preset.name}"`} aria-label={`Delete preset ${preset.name}`}
                                onClick={(e) => { e.stopPropagation(); void deleteUserPreset(preset.id); }}
                              >
                                <Trash2 size={11} />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                </div>
              );
            })
          )}
        </div>
      )}
    </section>
  );
};
