import React from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

export interface MobileDevelopStageControlsProps {
  visible: boolean;
  onPrev: () => void;
  onNext: () => void;
}

export const MobileDevelopStageControls: React.FC<MobileDevelopStageControlsProps> = ({
  visible,
  onPrev,
  onNext,
}) => {
  if (!visible) return null;
  return (
    <>
      <button
        type="button"
        className="mobile-stage-nav-btn is-prev"
        data-testid="btn-mobile-prev-photo"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onPrev();
        }}
        aria-label="Previous Photo"
      >
        <ChevronLeft size={18} />
      </button>
      <button
        type="button"
        className="mobile-stage-nav-btn is-next"
        data-testid="btn-mobile-next-photo"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onNext();
        }}
        aria-label="Next Photo"
      >
        <ChevronRight size={18} />
      </button>
    </>
  );
};
