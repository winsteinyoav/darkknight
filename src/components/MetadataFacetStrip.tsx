import React, { useMemo } from "react";
import { Aperture, Camera, FileImage, Gauge } from "lucide-react";
import type { PhotoRecord } from "../types/darkknight";
import {
  D14ListPhotosFilter,
  FacetBucket,
  computeMetadataFacets,
} from "../store/catalogMetadataFacets";

export interface MetadataFacetStripProps {
  allPhotos: readonly PhotoRecord[];
  filters: D14ListPhotosFilter;
  onChangeFilter: (patch: Partial<D14ListPhotosFilter>) => void;
}

interface FacetColumnProps {
  title: string;
  icon: React.ReactNode;
  activeValue?: string | null;
  onClearColumn: () => void;
  children: React.ReactNode;
}

const FacetColumn: React.FC<FacetColumnProps> = ({
  title,
  icon,
  activeValue,
  onClearColumn,
  children,
}) => (
  <div className="metadata-facet-col" role="group" aria-label={`${title} Filter`}>
    <div className="metadata-facet-col-header">
      <span className="metadata-facet-col-title">
        {icon}
        <span>{title}</span>
      </span>
      {activeValue && (
        <button
          type="button"
          className="metadata-facet-col-clear"
          onClick={onClearColumn}
          title={`Clear ${title} filter`}
        >
          All
        </button>
      )}
    </div>
    <div className="metadata-facet-list">{children}</div>
  </div>
);

export const MetadataFacetStrip: React.FC<MetadataFacetStripProps> = React.memo(
  ({ allPhotos, filters, onChangeFilter }) => {
    const facets = useMemo(() => computeMetadataFacets(allPhotos), [allPhotos]);

    const activeCam = filters.cameraModel?.trim().toLowerCase() ?? "";
    const activeLens = filters.lens?.trim().toLowerCase() ?? "";
    const activeIso = filters.isoRange ?? null;
    const rawActiveFmt = filters.format?.trim().toLowerCase() ?? "";
    const activeFmt = rawActiveFmt === "jpg" ? "jpeg" : rawActiveFmt;

    const renderBucket = (
      bucket: FacetBucket,
      testId: string,
      isActive: boolean,
      onClick: () => void
    ) => (
      <button
        key={`${testId}-${bucket.value}`}
        type="button"
        data-testid={testId}
        aria-pressed={isActive ? "true" : "false"}
        className={`metadata-facet-item ${isActive ? "is-active" : ""}`}
        onClick={onClick}
        title={`${bucket.label} (${bucket.count})`}
      >
        <span className="metadata-facet-label">{bucket.label}</span>
        <span className="metadata-facet-count tabular-nums">{bucket.count}</span>
      </button>
    );

    return (
      <div
        className="metadata-facet-strip"
        data-testid="metadata-facet-strip"
        role="region"
        aria-label="EXIF Metadata Facet Filters"
      >
        <FacetColumn
          title="Camera"
          icon={<Camera size={11} />}
          activeValue={filters.cameraModel}
          onClearColumn={() => onChangeFilter({ cameraModel: null })}
        >
          {facets.cameras.length === 0 ? (
            <div className="metadata-facet-empty">No camera EXIF</div>
          ) : (
            facets.cameras.map((bucket) => {
              const isActive =
                activeCam.length > 0 &&
                (activeCam === bucket.value.toLowerCase() ||
                  activeCam === bucket.label.toLowerCase());
              return renderBucket(
                bucket,
                `facet-camera-${bucket.slug}`,
                isActive,
                () => onChangeFilter({ cameraModel: isActive ? null : bucket.value })
              );
            })
          )}
        </FacetColumn>

        <FacetColumn
          title="Lens"
          icon={<Aperture size={11} />}
          activeValue={filters.lens}
          onClearColumn={() => onChangeFilter({ lens: null })}
        >
          {facets.lenses.length === 0 ? (
            <div className="metadata-facet-empty">No lens EXIF</div>
          ) : (
            facets.lenses.map((bucket) => {
              const isActive =
                activeLens.length > 0 &&
                activeLens === bucket.value.toLowerCase();
              return renderBucket(
                bucket,
                `facet-lens-${bucket.slug}`,
                isActive,
                () => onChangeFilter({ lens: isActive ? null : bucket.value })
              );
            })
          )}
        </FacetColumn>

        <FacetColumn
          title="ISO"
          icon={<Gauge size={11} />}
          activeValue={activeIso}
          onClearColumn={() => onChangeFilter({ isoRange: null })}
        >
          {facets.isoRanges.map((bucket) => {
            const isActive = activeIso === bucket.value;
            return (
              <button
                key={bucket.value}
                type="button"
                data-testid={`facet-iso-${bucket.value}`}
                aria-pressed={isActive ? "true" : "false"}
                className={`metadata-facet-item ${isActive ? "is-active" : ""}`}
                onClick={() =>
                  onChangeFilter({ isoRange: isActive ? null : bucket.value })
                }
                title={`ISO ${bucket.label} (${bucket.count})`}
              >
                <span className="metadata-facet-label">ISO {bucket.label}</span>
                <span className="metadata-facet-count tabular-nums">
                  {bucket.count}
                </span>
              </button>
            );
          })}
        </FacetColumn>

        <FacetColumn
          title="Format"
          icon={<FileImage size={11} />}
          activeValue={filters.format}
          onClearColumn={() => onChangeFilter({ format: null })}
        >
          {facets.formats.length === 0 ? (
            <div className="metadata-facet-empty">No formats</div>
          ) : (
            facets.formats.map((bucket) => {
              const isActive =
                activeFmt.length > 0 && activeFmt === bucket.slug;
              return renderBucket(
                bucket,
                `facet-format-${bucket.slug}`,
                isActive,
                () => onChangeFilter({ format: isActive ? null : bucket.value })
              );
            })
          )}
        </FacetColumn>
      </div>
    );
  }
);

MetadataFacetStrip.displayName = "MetadataFacetStrip";
