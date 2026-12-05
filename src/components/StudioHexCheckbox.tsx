import { useId } from "react";

export type StudioHexCheckboxStatus =
  | "completed"
  | "done"
  | "skipped"
  | "in_progress"
  | "running"
  | "pending"
  | "not_executed"
  | "failed"
  | "rejected"
  | "blocked";

export type NormalizedStudioHexStatus =
  | "completed"
  | "in_progress"
  | "pending"
  | "failed"
  | "blocked";

// Exact pointy-top vertical hexagon geometry from https://mstudiohub.com top navbar (svg.nav-section-logo)
export const STUDIO_HEX_OUTLINE_PATH =
  "M136.178 184.276V333.723L259 407.503L381.822 333.723V184.276L259 110.496L136.178 184.276ZM408.822 345.604C408.822 347.711 407.718 349.663 405.912 350.748L262.09 437.144L261.728 437.345C259.893 438.282 257.693 438.214 255.91 437.144L112.088 350.748C110.395 349.731 109.318 347.952 109.19 345.998L109.178 345.604V172.396C109.178 170.289 110.282 168.337 112.088 167.252L255.91 80.8564C257.812 79.7142 260.188 79.7142 262.09 80.8564L405.912 167.252C407.718 168.337 408.822 170.289 408.822 172.396V345.604Z";

export const STUDIO_HEX_CAVITY_PATH =
  "M136.178 184.276V333.723L259 407.503L381.822 333.723V184.276L259 110.496Z";

export const STUDIO_HEX_INNER_CORE_PATH =
  "M257.967 142.623C258.602 142.24 259.398 142.24 260.033 142.623L355.028 199.917C355.628 200.279 355.995 200.928 355.995 201.629V316.371C355.995 317.072 355.628 317.721 355.028 318.083L260.033 375.377C259.398 375.76 258.602 375.76 257.967 375.377L162.972 318.083C162.372 317.721 162.005 317.072 162.005 316.371V201.629C162.005 200.928 162.372 200.279 162.972 199.917L257.967 142.623Z";

const SIZE_CLASSES: Record<"xs" | "sm" | "md", string> = {
  xs: "w-[13px] h-[16px]",
  sm: "w-[15px] h-[18px]",
  md: "w-[16px] h-[19px]",
};

export function normalizeStudioHexStatus(
  status: StudioHexCheckboxStatus | string | undefined,
): NormalizedStudioHexStatus {
  const value = String(status || "").toLowerCase();
  if (value === "completed" || value === "done" || value === "skipped") {
    return "completed";
  }
  if (value === "in_progress" || value === "running") {
    return "in_progress";
  }
  if (value === "failed" || value === "rejected") {
    return "failed";
  }
  if (value === "blocked") {
    return "blocked";
  }
  return "pending";
}

export interface StudioHexCheckboxProps {
  status: StudioHexCheckboxStatus | string | undefined;
  size?: "xs" | "sm" | "md";
  className?: string;
  runningAnimation?: "pulse" | "rotate";
}

function RotatingHexOutline() {
  const id = useId();
  const clipId = `${id}-outline`;
  const gradientId = `${id}-highlight`;
  return (
    <>
      <defs>
        <clipPath id={clipId}>
          <path d={STUDIO_HEX_OUTLINE_PATH} clipRule="evenodd" />
        </clipPath>
        <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1="109" y1="259" x2="409" y2="259">
          <stop offset="35%" stopColor="currentColor" />
          <stop offset="65%" stopColor="var(--accent)" />
          <stop offset="100%" stopColor="color-mix(in srgb, var(--accent), var(--surface-text-strong) 60%)" />
        </linearGradient>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect
          data-testid="studio-hex-rotating-highlight"
          x="-20"
          y="-20"
          width="558"
          height="558"
          fill={`url(#${gradientId})`}
          className="origin-center [transform-box:view-box] motion-safe:animate-[spin_2.4s_linear_infinite]"
        />
      </g>
    </>
  );
}

/**
 * Pointy-top vertical hexagon task status checkbox matching M STUDIO's navbar icon,
 * tinted with the active theme's accent highlight color.
 */
export default function StudioHexCheckbox({
  status,
  size = "sm",
  className = "",
  runningAnimation = "pulse",
}: StudioHexCheckboxProps) {
  const normalizedStatus = normalizeStudioHexStatus(status);
  const sizeClass = SIZE_CLASSES[size];

  if (normalizedStatus === "completed") {
    return (
      <svg
        viewBox="104 74 310 370"
        aria-hidden="true"
        data-testid="studio-hex-checkbox"
        data-hex-status="completed"
        className={`shrink-0 theme-text ${sizeClass} ${className}`.trim()}
      >
        <path d={STUDIO_HEX_CAVITY_PATH} fill="currentColor" fillOpacity={0.18} />
        <path d={STUDIO_HEX_OUTLINE_PATH} fill="currentColor" />
        <polyline
          points="204 261 243 299 316 221"
          fill="none"
          stroke="currentColor"
          strokeWidth="30"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (normalizedStatus === "in_progress") {
    return (
      <svg
        viewBox="104 74 310 370"
        aria-hidden="true"
        data-testid="studio-hex-checkbox"
        data-hex-status="in_progress"
        className={`shrink-0 theme-text drop-shadow-[0_0_6px_var(--accent-subtle)] ${sizeClass} ${className}`.trim()}
      >
        {runningAnimation === "rotate" ? (
          <RotatingHexOutline />
        ) : (
          <>
            <path d={STUDIO_HEX_OUTLINE_PATH} fill="currentColor" />
            <path
              d={STUDIO_HEX_INNER_CORE_PATH}
              fill="currentColor"
              transform="translate(259 259) scale(0.5) translate(-259 -259)"
              className="animate-pulse motion-reduce:animate-none"
            />
          </>
        )}
      </svg>
    );
  }

  if (normalizedStatus === "failed") {
    return (
      <svg
        viewBox="104 74 310 370"
        aria-hidden="true"
        data-testid="studio-hex-checkbox"
        data-hex-status="failed"
        className={`shrink-0 text-[#f87171] ${sizeClass} ${className}`.trim()}
      >
        <path d={STUDIO_HEX_CAVITY_PATH} fill="currentColor" fillOpacity={0.12} />
        <path d={STUDIO_HEX_OUTLINE_PATH} fill="currentColor" />
        <path
          d="M218 218L300 300M300 218L218 300"
          fill="none"
          stroke="currentColor"
          strokeWidth="28"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (normalizedStatus === "blocked") {
    return (
      <svg
        viewBox="104 74 310 370"
        aria-hidden="true"
        data-testid="studio-hex-checkbox"
        data-hex-status="blocked"
        className={`shrink-0 text-[#fbbf24] ${sizeClass} ${className}`.trim()}
      >
        <path d={STUDIO_HEX_CAVITY_PATH} fill="currentColor" fillOpacity={0.12} />
        <path d={STUDIO_HEX_OUTLINE_PATH} fill="currentColor" />
        <line
          x1="259"
          y1="200"
          x2="259"
          y2="278"
          stroke="currentColor"
          strokeWidth="30"
          strokeLinecap="round"
        />
        <circle cx="259" cy="322" r="16" fill="currentColor" />
      </svg>
    );
  }

  return (
    <svg
      viewBox="104 74 310 370"
      aria-hidden="true"
      data-testid="studio-hex-checkbox"
      data-hex-status="pending"
      className={`shrink-0 opacity-65 ${sizeClass} ${className}`.trim()}
      style={{ color: "color-mix(in srgb, var(--accent-light) 42%, var(--surface-text-subtle))" }}
    >
      <path d={STUDIO_HEX_OUTLINE_PATH} fill="currentColor" />
    </svg>
  );
}
