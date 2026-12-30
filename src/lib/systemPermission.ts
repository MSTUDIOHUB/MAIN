const locations = {
  documents: ["文稿", "Documents"],
  desktop: ["桌面", "Desktop"],
  downloads: ["下载", "Downloads"],
  volumes: ["外部或网络卷", "External or network volumes"],
  automation: ["自动化", "Automation"],
  other: ["系统权限", "System permission"],
} as const;

export type SystemPermissionArea = keyof typeof locations;

// Native sends a cumulative update every four seconds. Never extend a
// displayed or operational pause indefinitely if the channel disconnects.
export const PERMISSION_HEARTBEAT_GRACE_MS = 12_000;

export interface SystemPermissionUpdate {
  readonly waitingFor: SystemPermissionArea | null;
  readonly pausedMs: number;
}

/** Local IPC only. The paired device receives just the display category. */
export interface ShellPermissionWatch {
  readonly signal: AbortSignal;
  readonly lifecycleDeadlineUnixMs?: number;
  readonly update: (value: SystemPermissionUpdate) => void;
}

export function isSystemPermissionArea(value: unknown): value is SystemPermissionArea {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(locations, value);
}

export function systemPermissionCopy(area: SystemPermissionArea, language: "zh" | "en") {
  const location = isSystemPermissionArea(area) ? locations[area] : locations.other;
  return language === "zh"
    ? {
        title: area === "other" ? "等待 macOS 授权" : "等待 Mac 授权 · " + location[0],
        detail: "请在 Mac 上处理系统弹窗。计时和重试已暂停，允许后自动继续。",
      }
    : {
        title: area === "other" ? "Waiting for macOS permission" : "Mac permission needed · " + location[1],
        detail: "Check the prompt on your Mac. The timer and retries are paused. Work continues automatically once allowed.",
      };
}
