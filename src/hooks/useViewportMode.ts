import { useEffect, useState } from "react";
import { isJsdomEnv } from "../engine/previewImageCache";

export type ViewportMode = "mobile" | "tablet" | "desktop";

export interface ViewportModeState {
  mode: ViewportMode;
  isMobile: boolean;
  isTablet: boolean;
  isDesktopViewport: boolean;
  isCoarsePointer: boolean;
  isLandscape: boolean;
}

function readViewportMode(): ViewportModeState {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function" ||
    isJsdomEnv()
  ) {
    return {
      mode: "desktop",
      isMobile: false,
      isTablet: false,
      isDesktopViewport: true,
      isCoarsePointer: false,
      isLandscape: true,
    };
  }
  const width = window.innerWidth || 1280;
  const height = window.innerHeight || 800;
  const isCoarsePointer = window.matchMedia("(pointer: coarse)").matches;
  const isLandscape = width > height;
  const isMobile =
    width <= 768 || (height <= 500 && isCoarsePointer);
  const isTablet = !isMobile && width < 1024;
  const mode: ViewportMode = isMobile ? "mobile" : isTablet ? "tablet" : "desktop";
  return {
    mode,
    isMobile,
    isTablet,
    isDesktopViewport: mode === "desktop",
    isCoarsePointer,
    isLandscape,
  };
}

export function useViewportMode(): ViewportModeState {
  const [state, setState] = useState<ViewportModeState>(() => readViewportMode());

  useEffect(() => {
    if (typeof window === "undefined" || isJsdomEnv()) return;
    const sync = () => {
      setState((prev) => {
        const next = readViewportMode();
        if (
          prev.mode === next.mode &&
          prev.isCoarsePointer === next.isCoarsePointer &&
          prev.isLandscape === next.isLandscape
        ) {
          return prev;
        }
        return next;
      });
    };
    window.addEventListener("resize", sync);
    window.addEventListener("orientationchange", sync);
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("orientationchange", sync);
    };
  }, []);

  return state;
}
