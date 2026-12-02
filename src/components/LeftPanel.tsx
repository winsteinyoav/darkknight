import React, { useMemo, useState } from "react";
import {
  Check,
  Flag as FlagIcon,
  Folder,
  FolderHeart,
  Image as ImageIcon,
  Layers,
  Plus,
  Sliders,
  Sparkles,
  Star,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { hasEdits } from "../types/darkknight";
import { useCatalog, useUi } from "../store/useDarkKnightStore";
import { DevelopLeftPanels } from "./DevelopLeftPanels";

export const LeftPanel: React.FC = () => {
  const { activeModule, openSmartCollectionModal } = useUi();
  const {
    allPhotos,
    selectedPhoto,
    selectedPhotoIds,
    filters,
    collections,
    activeCollectionId,
    keywords,
    activeKeyword,
    smartCollections,
    activeSmartCollectionId,
    setFilters,
    clearFilters,
    createCollection,
    deleteCollection,
    addSelectedToCollection,
    setActiveCollection,
    setActiveKeyword,
    deleteSmartCollection,
    setActiveSmartCollection,
  } = useCatalog();

  const [isCreatingCollection, setIsCreatingCollection] = useState(false);
  const [newCollectionName, setNewCollectionName] = useState("");
  const [isSavingCollection, setIsSavingCollection] = useState(false);

  const handleSaveCollection = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = newCollectionName.trim();
    if (!trimmed || isSavingCollection) return;
    setIsSavingCollection(true);
    try {
      const created = await createCollection(trimmed);
      if (created) {
        setNewCollectionName("");
        setIsCreatingCollection(false);
      }
    } finally {
      setIsSavingCollection(false);
    }
  };

  const selectedCount =
    selectedPhotoIds.length > 0
      ? selectedPhotoIds.length
      : selectedPhoto
        ? 1
        : 0;

  const stats = useMemo(() => {
    let picked = 0;
    let rejected = 0;
    let rated = 0;
    let edited = 0;
    const folderMap = new Map<string, number>();

    for (const p of allPhotos) {
      if (p.flag === "pick") picked++;
      if (p.flag === "reject") rejected++;
      if (p.rating > 0) rated++;
      if (hasEdits(p.edits)) edited++;
      folderMap.set(p.folderPath, (folderMap.get(p.folderPath) ?? 0) + 1);
    }
    return {
      total: allPhotos.length,
      picked,
      rejected,
      rated,
      edited,
      folders: Array.from(folderMap.entries()),
    };
  }, [allPhotos]);

  if (activeModule === "develop") {
    return (
      <aside className="side-panel side-panel-left develop-left-panel">
        <div className="develop-photo-strip">
          {selectedPhoto ? (
            <>
              <div className="develop-strip-name truncate" title={selectedPhoto.fileName}>
                {selectedPhoto.fileName}
              </div>
              <div className="develop-strip-meta tabular-nums">
                <span>
                  {selectedPhoto.width} × {selectedPhoto.height}
                </span>
                <span>{selectedPhoto.format.toUpperCase()}</span>
              </div>
            </>
          ) : (
            <div className="panel-muted">No photo selected</div>
          )}
        </div>

        <DevelopLeftPanels />
      </aside>
    );
  }

  return (
    <aside className="side-panel side-panel-left">
      <div className="panel-section">
        <div className="panel-section-header">Catalog</div>
        <button
          type="button"
          className={`catalog-nav-row ${!filters.folderPath && !filters.collectionId && !filters.smartCollectionId && !filters.keyword && (filters.flag === "all" || !filters.flag) && !filters.minRating ? "is-active" : ""}`}
          onClick={clearFilters}
        >
          <span className="catalog-nav-left">
            <ImageIcon size={13} />
            <span>All Photographs</span>
          </span>
          <span className="catalog-count tabular-nums">{stats.total}</span>
        </button>

        <button
          type="button"
          className={`catalog-nav-row ${filters.flag === "pick" ? "is-active" : ""}`}
          onClick={() => setFilters({ flag: filters.flag === "pick" ? "all" : "pick" })}
        >
          <span className="catalog-nav-left">
            <FlagIcon size={13} />
            <span>Picked</span>
          </span>
          <span className="catalog-count tabular-nums">{stats.picked}</span>
        </button>

        <button
          type="button"
          className={`catalog-nav-row ${filters.flag === "reject" ? "is-active" : ""}`}
          onClick={() =>
            setFilters({ flag: filters.flag === "reject" ? "all" : "reject" })
          }
        >
          <span className="catalog-nav-left">
            <FlagIcon size={13} className="muted-icon" />
            <span>Rejected</span>
          </span>
          <span className="catalog-count tabular-nums">{stats.rejected}</span>
        </button>

        <button
          type="button"
          className={`catalog-nav-row ${(filters.minRating ?? 0) >= 1 ? "is-active" : ""}`}
          onClick={() =>
            setFilters({ minRating: (filters.minRating ?? 0) >= 1 ? 0 : 1 })
          }
        >
          <span className="catalog-nav-left">
            <Star size={13} />
            <span>Rated (1+ Stars)</span>
          </span>
          <span className="catalog-count tabular-nums">{stats.rated}</span>
        </button>

        <div className="catalog-stat-row">
          <span className="catalog-nav-left">
            <Sliders size={13} />
            <span>Edited</span>
          </span>
          <span className="catalog-count tabular-nums">{stats.edited}</span>
        </div>
      </div>

      <div className="panel-section">
        <div className="panel-section-header">Folders</div>
        {stats.folders.length === 0 ? (
          <p className="panel-muted">No folders imported yet</p>
        ) : (
          stats.folders.map(([folderPath, count]) => {
            const label =
              folderPath.split(/[\\/]/).filter(Boolean).pop() ?? folderPath;
            const isActive = filters.folderPath === folderPath;
            return (
              <button
                key={folderPath}
                type="button"
                className={`catalog-nav-row ${isActive ? "is-active" : ""}`}
                onClick={() =>
                  setFilters({ folderPath: isActive ? null : folderPath })
                }
                title={folderPath}
              >
                <span className="catalog-nav-left truncate">
                  <Folder size={13} />
                  <span className="truncate">{label}</span>
                </span>
                <span className="catalog-count tabular-nums">{count}</span>
              </button>
            );
          })
        )}
      </div>

      <div className="panel-section" data-testid="panel-collections">
        <div className="panel-section-header panel-section-header-row">
          <span>Collections</span>
          <button
            type="button"
            data-testid="btn-create-collection"
            className="panel-header-icon-btn"
            onClick={() => {
              setIsCreatingCollection((prev) => !prev);
              setNewCollectionName("");
            }}
            title="Create New Collection"
            aria-label="Create Collection"
          >
            <Plus size={12} />
          </button>
        </div>

        {isCreatingCollection && (
          <form
            className="collection-create-form"
            onSubmit={(e) => void handleSaveCollection(e)}
          >
            <input
              type="text"
              data-testid="collection-name-input"
              className="collection-name-input"
              placeholder="Collection name..."
              maxLength={64}
              autoFocus
              value={newCollectionName}
              onChange={(e) => setNewCollectionName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setIsCreatingCollection(false);
                  setNewCollectionName("");
                }
              }}
            />
            <button
              type="submit"
              data-testid="btn-save-collection"
              className="collection-form-btn is-confirm"
              disabled={!newCollectionName.trim() || isSavingCollection}
              title="Save Collection"
              aria-label="Save Collection"
            >
              <Check size={12} />
            </button>
            <button
              type="button"
              className="collection-form-btn"
              onClick={() => {
                setIsCreatingCollection(false);
                setNewCollectionName("");
              }}
              title="Cancel"
              aria-label="Cancel"
            >
              <X size={12} />
            </button>
          </form>
        )}

        {collections.length === 0 ? (
          <p className="panel-muted">No collections yet. Click + to create one.</p>
        ) : (
          <div className="collections-list">
            {collections.map((col) => {
              const isActive = activeCollectionId === col.id;
              return (
                <div
                  key={col.id}
                  data-testid={`collection-item-${col.id}`}
                  data-active={isActive ? "true" : "false"}
                  className={`collection-row ${isActive ? "is-active" : ""}`}
                >
                  <button
                    type="button"
                    className="collection-row-main"
                    onClick={() =>
                      setActiveCollection(isActive ? null : col.id)
                    }
                    title={`Filter by collection "${col.name}"`}
                  >
                    <span className="catalog-nav-left truncate">
                      <FolderHeart size={13} />
                      <span className="truncate">{col.name}</span>
                    </span>
                    <span className="catalog-count tabular-nums">
                      {col.photoCount}
                    </span>
                  </button>
                  <div className="collection-row-actions">
                    <button
                      type="button"
                      data-testid={`btn-add-to-collection-${col.id}`}
                      className="collection-action-btn"
                      disabled={selectedCount === 0}
                      onClick={(e) => {
                        e.stopPropagation();
                        void addSelectedToCollection(col.id);
                      }}
                      title={`Add ${selectedCount} selected photo${selectedCount === 1 ? "" : "s"} to "${col.name}"`}
                      aria-label={`Add selected to ${col.name}`}
                    >
                      <Plus size={11} />
                    </button>
                    <button
                      type="button"
                      data-testid={`btn-delete-collection-${col.id}`}
                      className="collection-action-btn is-danger"
                      onClick={(e) => {
                        e.stopPropagation();
                        void deleteCollection(col.id);
                      }}
                      title={`Delete collection "${col.name}"`}
                      aria-label={`Delete collection ${col.name}`}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="panel-section" data-testid="panel-smart-collections">
        <div className="panel-section-header panel-section-header-row">
          <span>Smart Collections</span>
          <button
            type="button"
            data-testid="btn-create-smart-collection"
            className="panel-header-icon-btn"
            onClick={openSmartCollectionModal}
            title="Create New Smart Collection"
            aria-label="Create Smart Collection"
          >
            <Plus size={12} />
          </button>
        </div>

        <div className="collections-list">
          {smartCollections.map((sc) => {
            const isActive = activeSmartCollectionId === sc.id;
            return (
              <div
                key={sc.id}
                data-testid={`smart-collection-item-${sc.id}`}
                data-smart-collection-id={sc.id}
                data-active={isActive ? "true" : "false"}
                className={`collection-row ${isActive ? "is-active" : ""}`}
              >
                <button
                  type="button"
                  className="collection-row-main"
                  onClick={() =>
                    setActiveSmartCollection(isActive ? null : sc.id)
                  }
                  title={`Filter by Smart Collection "${sc.name}"`}
                >
                  <span className="catalog-nav-left truncate">
                    <Sparkles
                      size={12}
                      className={sc.isBuiltin ? "smart-builtin-icon" : undefined}
                    />
                    <span className="truncate">{sc.name}</span>
                  </span>
                  <span className="catalog-count tabular-nums">
                    {sc.photoCount}
                  </span>
                </button>
                {!sc.isBuiltin && (
                  <div className="collection-row-actions">
                    <button
                      type="button"
                      data-testid={`btn-delete-smart-collection-${sc.id}`}
                      className="collection-action-btn is-danger"
                      onClick={(e) => {
                        e.stopPropagation();
                        void deleteSmartCollection(sc.id);
                      }}
                      title={`Delete Smart Collection "${sc.name}"`}
                      aria-label={`Delete smart collection ${sc.name}`}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="panel-section" data-testid="panel-sidebar-keywords">
        <div className="panel-section-header panel-section-header-row">
          <span className="keyword-header-title">
            <Tag size={11} />
            <span>Keywords</span>
          </span>
          {keywords.length > 0 && (
            <span className="catalog-count tabular-nums">{keywords.length}</span>
          )}
        </div>

        {keywords.length === 0 ? (
          <p className="panel-muted">No keywords yet. Tag photos in Inspector.</p>
        ) : (
          <div className="sidebar-keywords-wrap">
            {keywords.map((kw) => {
              const isActive = activeKeyword === kw.name;
              return (
                <button
                  key={kw.id}
                  type="button"
                  data-testid={`sidebar-keyword-${kw.name}`}
                  data-active={isActive ? "true" : "false"}
                  className={`sidebar-keyword-chip ${isActive ? "is-active" : ""}`}
                  onClick={() => setActiveKeyword(isActive ? null : kw.name)}
                  title={`Filter Library by keyword "${kw.name}"`}
                >
                  <span className="truncate">{kw.name}</span>
                  <span className="sidebar-keyword-count tabular-nums">
                    {kw.photoCount}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="panel-section panel-section-bottom">
        <div className="panel-section-header">Quick Culling</div>
        <div className="shortcut-hint-list">
          <div className="shortcut-hint-row">
            <kbd>P / X / U</kbd>
            <span>Pick / Reject / Unflag</span>
          </div>
          <div className="shortcut-hint-row">
            <kbd>0 – 5</kbd>
            <span>Star Rating</span>
          </div>
          <div className="shortcut-hint-row">
            <kbd>C / N</kbd>
            <span>Compare / Survey View</span>
          </div>
          <div className="shortcut-hint-row">
            <kbd>{typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "Cmd+'" : "Ctrl+'"}</kbd>
            <span>Virtual Copy</span>
          </div>
          <div className="shortcut-hint-row">
            <kbd>D</kbd>
            <span>Open Develop</span>
          </div>
        </div>
      </div>

      <div className="panel-footer-meta">
        <Layers size={11} />
        <span>Non-Destructive Catalog</span>
      </div>
    </aside>
  );
};
