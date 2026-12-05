import React, { useId } from "react";

export interface BrandLogoProps {
  /** Height in pixels (width scales proportionally to 1.63:1 when unframed, or 1:1 when framed). */
  size?: number;
  /** When true, wraps the Prism Joust mark inside its matte-obsidian rounded app-icon tile. */
  framed?: boolean;
  className?: string;
  /** Optional accessible label; omit for decorative icons paired with visible "DarkKnight" text. */
  ariaLabel?: string;
}

/**
 * Official DarkKnight "Prism Joust" (PJ-1) vector logo component.
 * Uses React `useId()` so multiple instances on screen never collide SVG gradient IDs.
 */
export const BrandLogo: React.FC<BrandLogoProps> = ({
  size = 20,
  framed = false,
  className = "",
  ariaLabel,
}) => {
  const uid = useId().replace(/:/g, "");
  const width = framed ? size : Math.round(size * 1.633);
  const height = size;
  const viewBox = framed ? "0 0 512 512" : "46 124 418 256";

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={viewBox}
      width={width}
      height={height}
      className={`dk-brand-logo ${framed ? "is-framed" : "is-mark"} ${className}`.trim()}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
      focusable="false"
    >
      <defs>
        {framed && (
          <radialGradient id={`${uid}-bg`} cx="50%" cy="38%" r="68%">
            <stop offset="0%" stopColor="#151822" />
            <stop offset="72%" stopColor="#0a0b0e" />
            <stop offset="100%" stopColor="#08090c" />
          </radialGradient>
        )}
        <linearGradient
          id={`${uid}-cloak-rim`}
          x1="86"
          y1="274"
          x2="306"
          y2="210"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#b4bcc7" />
          <stop offset="52%" stopColor="#edf0f5" />
          <stop offset="100%" stopColor="#cfd6e0" />
        </linearGradient>
        <linearGradient
          id={`${uid}-cloak-body`}
          x1="120"
          y1="205"
          x2="292"
          y2="282"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#3c4452" />
          <stop offset="100%" stopColor="#2c323d" />
        </linearGradient>
        <linearGradient
          id={`${uid}-helm-dome`}
          x1="286"
          y1="132"
          x2="352"
          y2="238"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#606978" />
          <stop offset="55%" stopColor="#454d5b" />
          <stop offset="100%" stopColor="#323844" />
        </linearGradient>
        <linearGradient
          id={`${uid}-visor`}
          x1="306"
          y1="158"
          x2="368"
          y2="246"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#e7ebf2" />
          <stop offset="65%" stopColor="#cbd1db" />
          <stop offset="100%" stopColor="#b5bcc8" />
        </linearGradient>
        <linearGradient
          id={`${uid}-shaft`}
          x1="54"
          y1="328"
          x2="368"
          y2="328"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#bfc6d1" />
          <stop offset="55%" stopColor="#d4dae3" />
          <stop offset="100%" stopColor="#c3cad5" />
        </linearGradient>
        <linearGradient
          id={`${uid}-cobalt`}
          x1="366"
          y1="280"
          x2="460"
          y2="328"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#5a9bff" />
          <stop offset="100%" stopColor="#3478f6" />
        </linearGradient>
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
        <path
          d="M 86 284 C 134 164 266 144 306 238 C 308 253 308 270 305 284 C 282 214 196 206 160 284 Z"
          fill={`url(#${uid}-cloak-body)`}
        />
        <path
          d="M 86 284 C 134 164 266 144 306 238 C 308 253 308 270 305 284 C 296 234 252 182 192 194 C 148 203 122 242 108 284 Z"
          fill={`url(#${uid}-cloak-rim)`}
        />
        <path
          d="M 272 184 C 276 140 308 124 338 130 C 352 133 363 144 369 159 L 344 252 L 306 226 C 296 208 286 193 272 184 Z"
          fill={`url(#${uid}-helm-dome)`}
        />
        <path
          d="M 307 166 L 366 153 L 374 195 L 334 181 L 339 195 L 376 209 L 344 252 L 307 210 Z"
          fill={`url(#${uid}-visor)`}
        />
        <polygon points="360,203 376,209 344,252" fill="#f2f5fa" />

        <polygon
          points="82,299 156,299 150,312 76,312"
          fill={`url(#${uid}-shaft)`}
        />
        <polygon
          points="56,321 146,321 140,335 50,335"
          fill={`url(#${uid}-shaft)`}
        />
        <polygon
          points="70,344 138,344 132,357 64,357"
          fill={`url(#${uid}-shaft)`}
        />
        <polygon
          points="157,321 222,321 222,335 151,335"
          fill={`url(#${uid}-shaft)`}
        />
        <rect x="282" y="321" width="84" height="14" fill={`url(#${uid}-shaft)`} />

        <path
          d="M 240 298 L 267 298 Q 274 298 279 304 L 283 310 Q 285 313 285 317 L 285 321 L 275 321 L 275 347 Q 275 359 263 359 L 239 359 Q 227 359 227 347 L 227 310 Q 227 298 240 298 Z"
          fill="#c3cad5"
        />

        <polygon points="322,294 295,328 322,328" fill="#535c6b" />
        <polygon points="322,294 349,328 322,328" fill="#687385" />
        <polygon points="295,328 322,362 322,328" fill="#2d333d" />
        <polygon points="349,328 322,362 322,328" fill="#3e4654" />

        <polygon points="366,281 460,328 366,328" fill={`url(#${uid}-cobalt)`} />
        <polygon points="366,328 460,328 366,375" fill="#ffffff" />
      </g>
    </svg>
  );
};
