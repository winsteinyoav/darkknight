import React, { useEffect, useState } from "react";

export interface SafeImageProps {
  src?: string | null;
  fallbackSrc?: string | null;
  alt: string;
  className?: string;
  draggable?: boolean;
  "data-testid"?: string;
  renderFallback: () => React.ReactNode;
}

export const SafeImage: React.FC<SafeImageProps> = ({
  src,
  fallbackSrc,
  alt,
  className,
  draggable,
  "data-testid": testId,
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

  useEffect(() => {
    setAttempt((prev) =>
      prev.key === candidatesKey ? prev : { key: candidatesKey, idx: 0 }
    );
  }, [candidatesKey]);

  const attemptIdx = attempt.key === candidatesKey ? attempt.idx : 0;

  if (attemptIdx >= candidates.length) {
    return <>{renderFallback()}</>;
  }

  return (
    <img
      src={candidates[attemptIdx]}
      alt={alt}
      className={className}
      draggable={draggable}
      data-testid={testId}
      onError={() =>
        setAttempt((prev) => ({
          key: candidatesKey,
          idx: (prev.key === candidatesKey ? prev.idx : 0) + 1,
        }))
      }
    />
  );
};
