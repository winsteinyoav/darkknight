import React from "react";
import { FolderPlus, Sparkles } from "lucide-react";

export interface MobileLibraryEmptyStateProps {
  onImportPhotos: () => void;
  onLoadDemo?: () => void;
}

export const MobileLibraryEmptyState: React.FC<MobileLibraryEmptyStateProps> = ({
  onImportPhotos,
  onLoadDemo,
}) => {
  return (
    <div className="empty-card mobile-empty-card" data-testid="mobile-empty-state">
      <h2 className="empty-title">DarkKnight Mobile</h2>
      <p className="empty-subtitle">
        Import RAW (.CR3, .DNG, .ARW, .NEF), HEIC, or JPEG photos from your camera
        roll or Files — decoded locally right on your phone.
      </p>
      <div className="mobile-empty-actions">
        <button
          type="button"
          data-testid="btn-mobile-empty-import"
          className="dk-btn dk-btn-primary mobile-empty-cta"
          onClick={onImportPhotos}
        >
          <FolderPlus size={16} />
          <span>Import Photos / RAW</span>
        </button>
        {onLoadDemo && (
          <button
            type="button"
            data-testid="btn-mobile-empty-demo"
            className="dk-btn dk-btn-secondary mobile-empty-cta"
            onClick={onLoadDemo}
          >
            <Sparkles size={15} />
            <span>Try Demo Gallery</span>
          </button>
        )}
      </div>
    </div>
  );
};
