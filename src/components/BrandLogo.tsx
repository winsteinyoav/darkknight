import React, { useId } from "react";

export interface BrandLogoProps {
  /** Square icon size in pixels. */
  size?: number;
  /** When true, wraps the optical lens mark inside its matte-obsidian rounded app-icon tile. */
  framed?: boolean;
  className?: string;
  /** Optional accessible label; omit for decorative icons paired with visible "DarkKnight" text. */
  ariaLabel?: string;
}

const APERTURE_BLADES: ReadonlyArray<readonly [number, number, number, number]> = Array.from(
  { length: 6 },
  (_, i) => {
    const a1 = (i * Math.PI) / 3 - Math.PI / 2;
    const a2 = a1 + Math.PI / 2.25;
    return [
      Number((256 + Math.cos(a1) * 76).toFixed(1)),
      Number((256 + Math.sin(a1) * 76).toFixed(1)),
      Number((256 + Math.cos(a2) * 168).toFixed(1)),
      Number((256 + Math.sin(a2) * 168).toFixed(1)),
    ] as const;
  }
);

/**
 * DarkKnight Optical Lens vector logo component.
 * Symmetric 6-blade camera aperture + cobalt precision lens ring that stays razor-sharp
 * from 16px favicons & 18px TopBar icons up to full-size modal/empty-state emblems.
 */
export const BrandLogo: React.FC<BrandLogoProps> = ({
  size = 20,
  framed = false,
  className = "",
  ariaLabel,
}) => {
  const uid = useId().replace(/:/g, "");
  const viewBox = framed ? "0 0 512 512" : "56 56 400 400";

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={viewBox}
      width={size}
      height={size}
      className={`dk-brand-logo ${framed ? "is-framed" : "is-mark"} ${className}`.trim()}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
      focusable="false"
    >
      <defs>
        {framed && (
          <radialGradient id={`${uid}-bg`} cx="50%" cy="38%" r="68%">
            <stop offset="0%" stopColor="#151924" />
            <stop offset="72%" stopColor="#0a0b0e" />
            <stop offset="100%" stopColor="#08090c" />
          </radialGradient>
        )}
        <linearGradient
          id={`${uid}-ring`}
          x1="88"
          y1="88"
          x2="424"
          y2="424"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#69a3ff" />
          <stop offset="52%" stopColor="#4c8bf5" />
          <stop offset="100%" stopColor="#2e67d4" />
        </linearGradient>
        <radialGradient id={`${uid}-glass`} cx="40%" cy="34%" r="68%">
          <stop offset="0%" stopColor="#1d2740" />
          <stop offset="65%" stopColor="#0e121c" />
          <stop offset="100%" stopColor="#090b10" />
        </radialGradient>
        <clipPath id={`${uid}-iris-clip`}>
          <circle cx="256" cy="256" r="164" />
        </clipPath>
      </defs>

      {framed && (
        <>
          <rect width="512" height="512" rx="112" fill={`url(#${uid}-bg)`} />
          <rect
            x="4"
            y="4"
            width="504"
            height="504"
            rx="108"
            fill="none"
            stroke="rgba(255,255,255,0.1)"
            strokeWidth="4"
          />
        </>
      )}

      <g
        transform={
          framed
            ? "translate(256 256) scale(0.92) translate(-256 -256)"
            : undefined
        }
      >
        <circle cx="256" cy="256" r="168" fill={`url(#${uid}-glass)`} />
        <g
          clipPath={`url(#${uid}-iris-clip)`}
          stroke="#dce2ec"
          strokeWidth="22"
          strokeLinecap="round"
        >
          {APERTURE_BLADES.map(([x1, y1, x2, y2], idx) => (
            <line key={idx} x1={x1} y1={y1} x2={x2} y2={y2} />
          ))}
        </g>
        <circle
          cx="256"
          cy="256"
          r="174"
          fill="none"
          stroke={`url(#${uid}-ring)`}
          strokeWidth="28"
        />
        <circle
          cx="256"
          cy="256"
          r="68"
          fill="#0b0e16"
          stroke={`url(#${uid}-ring)`}
          strokeWidth="20"
        />
        <circle cx="234" cy="234" r="14" fill="#ffffff" fillOpacity="0.88" />
      </g>
    </svg>
  );
};
