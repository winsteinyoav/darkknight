import React from "react";
import {
  Brush,
  CircleDot,
  Contrast,
  Copy,
  Eye,
  EyeOff,
  Palette,
  Plus,
  Sparkles,
  SquareSplitVertical,
  Sun,
  Trash2,
} from "lucide-react";
import {
  MAX_MASK_LAYERS,
  MaskLayer,
  MaskType,
} from "../types/maskTypes";

export interface MaskLayerListProps {
  masks: readonly MaskLayer[];
  activeMaskId: string | null;
  disabled?: boolean;
  onAddMask: (type: MaskType) => void;
  onSelectMask: (id: string | null) => void;
  onToggleEnabled: (id: string) => void;
  onToggleInverted: (id: string) => void;
  onDuplicateMask: (id: string) => void;
  onDeleteMask: (id: string) => void;
}

function renderMaskTypeIcon(type: MaskType | "brush"): React.ReactNode {
  switch (type) {
    case "linear":
      return <SquareSplitVertical size={12} className="mask-type-icon" />;
    case "radial":
      return <CircleDot size={12} className="mask-type-icon" />;
    case "luminance":
      return <Sun size={12} className="mask-type-icon" />;
    case "colorRange":
      return <Palette size={12} className="mask-type-icon" />;
    case "brush":
      return <Brush size={12} className="mask-type-icon" />;
    case "alphaMap":
      return <Sparkles size={12} className="mask-type-icon" />;
  }
}

export const MaskLayerList: React.FC<MaskLayerListProps> = ({
  masks,
  activeMaskId,
  disabled = false,
  onAddMask,
  onSelectMask,
  onToggleEnabled,
  onToggleInverted,
  onDuplicateMask,
  onDeleteMask,
}) => {
  const atLimit = masks.length >= MAX_MASK_LAYERS;
  const addDisabled = disabled || atLimit;

  return (
    <>
      {/* Add Mask Creation Row */}
      <div className="masks-add-row" role="group" aria-label="Add mask">
        <button
          type="button"
          data-testid="btn-add-mask-linear"
          className="masks-add-btn"
          disabled={addDisabled}
          onClick={() => onAddMask("linear")}
          title={
            atLimit
              ? "Max 8 masks"
              : "Add Linear Gradient mask (graduated filter)"
          }
        >
          <Plus size={11} />
          <span>Linear</span>
        </button>
        <button
          type="button"
          data-testid="btn-add-mask-radial"
          className="masks-add-btn"
          disabled={addDisabled}
          onClick={() => onAddMask("radial")}
          title={
            atLimit
              ? "Max 8 masks"
              : "Add Radial Gradient mask (Shift+M)"
          }
        >
          <Plus size={11} />
          <span>Radial</span>
        </button>
        <button
          type="button"
          data-testid="btn-add-mask-luminance"
          className="masks-add-btn"
          disabled={addDisabled}
          onClick={() => onAddMask("luminance")}
          title={
            atLimit
              ? "Max 8 masks"
              : "Add Luminance Range mask (target highlights/shadows)"
          }
        >
          <Plus size={11} />
          <span>Luminance</span>
        </button>
        <button
          type="button"
          data-testid="btn-add-mask-color-range"
          className="masks-add-btn"
          disabled={addDisabled}
          onClick={() => onAddMask("colorRange")}
          title={
            atLimit
              ? "Max 8 masks"
              : "Add Color Range mask (isolate specific hue)"
          }
        >
          <Plus size={11} />
          <span>Color</span>
        </button>
        <button
          type="button"
          data-testid="btn-add-mask-brush"
          className="masks-add-btn"
          disabled={addDisabled}
          onClick={() => onAddMask("brush" as MaskType)}
          title={
            atLimit
              ? "Max 8 masks"
              : "Add Freehand Brush mask (K)"
          }
        >
          <Brush size={11} />
          <span>Brush (K)</span>
        </button>
      </div>

      {atLimit && (
        <div className="masks-limit-note">
          Maximum of {MAX_MASK_LAYERS} mask layers reached.
        </div>
      )}

      {/* Mask Layer Stack */}
      {masks.length === 0 ? (
        <div className="masks-empty-state">
          Add a Linear, Radial, Luminance, Color Range, or Brush (K) mask to
          apply selective local edits.
        </div>
      ) : (
        <div className="masks-layer-list" role="list">
          {masks.map((mask) => {
            const isActive = mask.id === activeMaskId;
            return (
              <div
                key={mask.id}
                role="listitem"
                data-testid={`mask-layer-${mask.id}`}
                data-active={isActive ? "true" : "false"}
                className={`mask-layer-row ${isActive ? "is-active" : ""} ${
                  !mask.enabled ? "is-disabled-layer" : ""
                }`}
                onClick={() => {
                  if (!disabled) onSelectMask(mask.id);
                }}
              >
                <div
                  data-testid={`mask-item-${mask.id}`}
                  data-active={isActive ? "true" : "false"}
                  className="mask-layer-main"
                  title={mask.name}
                >
                  {renderMaskTypeIcon(mask.type)}
                  <span className="mask-layer-name truncate">{mask.name}</span>
                  {mask.inverted && (
                    <span
                      className="mask-inverted-pill"
                      title="Mask is inverted"
                    >
                      Inv
                    </span>
                  )}
                </div>

                <div
                  className="mask-layer-actions"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    data-testid={`btn-mask-toggle-${mask.id}`}
                    className={`mask-action-btn ${
                      !mask.enabled ? "is-muted" : ""
                    }`}
                    disabled={disabled}
                    aria-pressed={mask.enabled}
                    aria-label={
                      mask.enabled ? `Hide ${mask.name}` : `Show ${mask.name}`
                    }
                    title={
                      mask.enabled ? "Hide mask layer" : "Show mask layer"
                    }
                    onClick={() => onToggleEnabled(mask.id)}
                  >
                    {mask.enabled ? <Eye size={12} /> : <EyeOff size={12} />}
                  </button>

                  <button
                    type="button"
                    data-testid={`btn-mask-invert-${mask.id}`}
                    className={`mask-action-btn ${
                      mask.inverted ? "is-inverted-active" : ""
                    }`}
                    disabled={disabled}
                    aria-pressed={mask.inverted}
                    aria-label={`Invert ${mask.name}`}
                    title={mask.inverted ? "Un-invert mask" : "Invert mask"}
                    onClick={() => onToggleInverted(mask.id)}
                  >
                    <Contrast size={12} />
                  </button>

                  <button
                    type="button"
                    data-testid={`btn-mask-duplicate-${mask.id}`}
                    className="mask-action-btn"
                    disabled={disabled || atLimit}
                    aria-label={`Duplicate ${mask.name}`}
                    title={atLimit ? "Max 8 masks" : "Duplicate mask layer"}
                    onClick={() => onDuplicateMask(mask.id)}
                  >
                    <Copy size={11} />
                  </button>

                  <button
                    type="button"
                    data-testid={`btn-mask-delete-${mask.id}`}
                    className="mask-action-btn mask-action-delete"
                    disabled={disabled}
                    aria-label={`Delete ${mask.name}`}
                    title="Delete mask layer"
                    onClick={() => onDeleteMask(mask.id)}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
};
