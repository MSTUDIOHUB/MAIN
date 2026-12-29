import { useId } from "react";
import { IconConversation } from "./Icons";

export function SidebarSessionIcon({ running, zh }: { running: boolean; zh: boolean }) {
  const gradientId = useId();
  if (!running) return <IconConversation className="sidebar-chat-icon size-3.5" aria-hidden="true" />;
  const label = zh ? "正在运行" : "Running";
  return (
    <span className="sidebar-session-busy flex h-[18px] w-4 shrink-0 items-center justify-center"
      data-testid="sidebar-session-running-icon" role="img" aria-label={label} title={label}>
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"
        data-testid="sidebar-session-running-highlight"
        className="theme-text size-4 shrink-0 origin-center motion-safe:animate-spin">
        <defs>
          <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1="8" y1="2" x2="14" y2="8">
            <stop offset="0%" stopColor="currentColor" stopOpacity={0.22} />
            <stop offset="67%" stopColor="currentColor" />
            <stop offset="100%" stopColor="color-mix(in srgb, currentColor 65%, var(--surface-text-strong))" />
          </linearGradient>
        </defs>
        <circle cx={8} cy={8} r={6} stroke="currentColor" strokeOpacity={0.2} strokeWidth={1.5} />
        <path d="M8 2a6 6 0 0 1 6 6" stroke={`url(#${gradientId})`} strokeWidth={1.65} strokeLinecap="round" />
      </svg>
    </span>
  );
}
