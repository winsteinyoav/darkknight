import React, { useCallback, useEffect, useRef, useState } from "react";

const isJsdom = (): boolean =>
  typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);

export interface SafeImageProps {
  src?: string | null;
  fallbackSrc?: string | null;
  alt: string;
  className?: string;
  style?: React.CSSProperties;
  draggable?: boolean;
  "data-testid"?: string;
  onError?: (failedUrl: string) => void;
  renderFallback: () => React.ReactNode;
}

export const SafeImage: React.FC<SafeImageProps> = ({
  src,
  fallbackSrc,
  alt,
  className,
  style,
  draggable,
  "data-testid": testId,
  onError,
  renderFallback,
}) => {
  const primary = src?.trim() || "";
  const fallback = fallbackSrc?.trim() || "";

  const candidates: string[] = [];
  if (primary) candidates.push(primary);
  if (fallback && fallback !== primary) candidates.push(fallback);

  const candidatesKey = `${primary}\0${fallback}`;
  const [attempt, setAttempt] = useState<{ key: string; idx: number }>({
    key: candidatesKey,
    idx: 0,
  });
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    setAttempt((prev) =>
      prev.key === candidatesKey ? prev : { key: candidatesKey, idx: 0 }
    );
  }, [candidatesKey]);

  const attemptIdx = attempt.key === candidatesKey ? attempt.idx : 0;
  const activeSrc = attemptIdx < candidates.length ? candidates[attemptIdx] : "";

  const advanceOnFailure = useCallback(
    (failedUrl: string) => {
      onError?.(failedUrl);
      setAttempt((prev) => {
        const curIdx = prev.key === candidatesKey ? prev.idx : 0;
        return { key: candidatesKey, idx: curIdx + 1 };
      });
    },
    [candidatesKey, onError]
  );

  // Catch synchronously-failed or cached-404 images whose error fired before effect commit
  useEffect(() => {
    if (!activeSrc || isJsdom()) return;
    const el = imgRef.current;
    if (el && el.complete && (el.naturalWidth <= 0 || el.naturalHeight <= 0)) {
      advanceOnFailure(activeSrc);
    }
  }, [activeSrc, attemptIdx, advanceOnFailure]);

  if (attemptIdx >= candidates.length) {
    return <>{renderFallback()}</>;
  }

  return (
    <img
      ref={imgRef}
      src={activeSrc}
      alt={alt}
      className={className}
      style={style}
      draggable={draggable}
      data-testid={testId}
      onLoad={(e) => {
        if (!isJsdom() && (e.currentTarget.naturalWidth <= 0 || e.currentTarget.naturalHeight <= 0)) {
          advanceOnFailure(activeSrc);
        }
      }}
      onError={() => advanceOnFailure(activeSrc)}
    />
  );
};
