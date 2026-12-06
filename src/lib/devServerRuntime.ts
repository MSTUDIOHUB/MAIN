import type { PlanExecutionEvidenceEntry } from "./workflowModels";

export type PtyObservationStatus = "unknown" | "running" | "ready" | "failed" | "stopped";

export type DevServerNextCapability = "launch" | "observe_pty" | "browser" | "reconcile";

export interface DevServerRuntimeState {
  status: "none" | "pending" | PtyObservationStatus;
  url: string | null;
  foregroundGeneration: number | null;
  outputSequence: number | null;
  terminalBusy: boolean;
  portConflict: boolean;
  nextCapability: DevServerNextCapability;
}

export interface PtyCommandFailureSemantics {
  kind: "pty_occupied" | "port_conflict" | "other";
  terminalBusy: boolean;
  portConflict: boolean;
  nextCapability: "observe_pty" | "probe_existing_service" | "launch";
}

const LOCAL_DEV_SERVER_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/[^\s'"`<>()\]}]*)?/gi;
const PTY_OCCUPIED_MARKER_RE = /\b(?:PTY_BUSY|PTY_FOREGROUND_UNKNOWN)\b/i;
const PORT_CONFLICT_MARKER_RE = /\b(?:address\s+already\s+in\s+use|EADDRINUSE)\b/i;
const LOCAL_HEALTH_PROBE_RE = /\b(?:curl|wget|http(?:ie)?)\b[\s\S]{0,180}\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[?::1\]?)(?::\d+)?/i;

function normalizeLocalDevServerUrl(value: string): string {
  return value.replace(/[.,;:!?]+$/g, "");
}

export function extractLocalDevServerUrls(value: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of String(value || "").matchAll(LOCAL_DEV_SERVER_URL_RE)) {
    const url = normalizeLocalDevServerUrl(String(match[0] || ""));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

/**
 * A busy integrated PTY means that its foreground process is still alive. It
 * is an observation requirement, not proof that the dev-server port is in use
 * and not proof that every command channel is unavailable.
 */
export function classifyPtyCommandFailure(value: string): PtyCommandFailureSemantics {
  const text = String(value || "");
  if (PTY_OCCUPIED_MARKER_RE.test(text)) {
    return {
      kind: "pty_occupied",
      terminalBusy: true,
      portConflict: false,
      nextCapability: "observe_pty",
    };
  }
  if (PORT_CONFLICT_MARKER_RE.test(text)) {
    return {
      kind: "port_conflict",
      terminalBusy: false,
      portConflict: true,
      nextCapability: "probe_existing_service",
    };
  }
  return {
    kind: "other",
    terminalBusy: false,
    portConflict: false,
    nextCapability: "launch",
  };
}

export function isLocalDevServerHealthProbeCommand(value: string): boolean {
  return LOCAL_HEALTH_PROBE_RE.test(String(value || ""));
}

function observationBelongsToLaunch(
  entry: PlanExecutionEvidenceEntry,
  launch: PlanExecutionEvidenceEntry | null,
): boolean {
  if (!launch) return true;
  if (Number(entry.createdAt || 0) < Number(launch.createdAt || 0)) return false;
  if (
    typeof launch.foregroundGeneration === "number" &&
    entry.foregroundGeneration !== launch.foregroundGeneration
  ) {
    // Once the launch has a generation identity, an unversioned terminal tail
    // is not allowed to prove readiness. It may contain stale ready text from
    // an older foreground process.
    return false;
  }
  return true;
}

export function resolveDevServerRuntimeState(
  ledger: PlanExecutionEvidenceEntry[],
): DevServerRuntimeState {
  let latestLaunch: PlanExecutionEvidenceEntry | null = null;
  let status: DevServerRuntimeState["status"] = "none";
  let url: string | null = null;
  let foregroundGeneration: number | null = null;
  let outputSequence: number | null = null;
  let terminalBusy = false;
  let portConflict = false;

  for (const entry of ledger) {
    if (entry.sourceTool === "execute_command" && entry.observationStatus === "pending") {
      latestLaunch = entry;
      status = "pending";
      url = null;
      foregroundGeneration = entry.foregroundGeneration ?? null;
      outputSequence = entry.outputSequence ?? null;
      terminalBusy = entry.terminalBusy === true;
      portConflict = entry.portConflict === true;
      continue;
    }
    if (entry.sourceTool === "execute_command" && entry.observationStatus === "failed") {
      latestLaunch = entry;
      status = "failed";
      url = null;
      foregroundGeneration = entry.foregroundGeneration ?? foregroundGeneration;
      outputSequence = entry.outputSequence ?? outputSequence;
      terminalBusy = false;
      portConflict = entry.portConflict === true;
      continue;
    }
    if (entry.sourceTool === "execute_command" && entry.observationStatus === "running") {
      // A running execute_command entry is itself a launch boundary. Record it
      // exactly like a pending launch so later PTY observations must match its
      // generation; otherwise an old ready tail can incorrectly validate the
      // newly started server. Readiness is sticky only for PTY observations
      // inside one generation, never across a new execute_command launch.
      latestLaunch = entry;
      status = "running";
      url = null;
      foregroundGeneration = entry.foregroundGeneration ?? null;
      outputSequence = entry.outputSequence ?? null;
      terminalBusy = true;
      portConflict = false;
      continue;
    }
    if (
      entry.sourceTool === "run_command" &&
      entry.observationStatus !== "failed" &&
      status === "failed" &&
      portConflict &&
      isLocalDevServerHealthProbeCommand(entry.value || entry.target || "") &&
      latestLaunch?.devServerPort !== undefined &&
      entry.devServerPort === latestLaunch.devServerPort
    ) {
      const probeUrls = extractLocalDevServerUrls(entry.value || entry.target || "");
      status = "ready";
      url = probeUrls[probeUrls.length - 1] || url;
      portConflict = false;
      continue;
    }
    if (
      !entry.observationStatus ||
      !["read_pty_buffer", "read_pty_tail", "read_pty_since", "get_pty_status"].includes(entry.sourceTool) ||
      !observationBelongsToLaunch(entry, latestLaunch)
    ) {
      continue;
    }
    if (entry.observationStatus === "unknown" && status !== "none" && status !== "unknown") {
      continue;
    }
    // Readiness is sticky for the current generation. A later incremental
    // observation that merely says the process is still running must not send
    // the lifecycle backwards to starting; only stopped/failed or a new launch
    // can invalidate a ready state.
    status = status === "ready" && entry.observationStatus === "running"
      ? "ready"
      : entry.observationStatus;
    foregroundGeneration = entry.foregroundGeneration ?? foregroundGeneration;
    outputSequence = entry.outputSequence ?? outputSequence;
    terminalBusy = entry.terminalBusy === true || entry.observationStatus === "running";
    portConflict = entry.portConflict === true;
    if (entry.observationStatus === "ready") {
      url = extractLocalDevServerUrls(entry.value)[0] || url;
    } else if (entry.observationStatus === "failed" || entry.observationStatus === "stopped") {
      url = null;
      terminalBusy = false;
    }
  }

  const nextCapability: DevServerNextCapability =
    status === "pending" || status === "running" || status === "unknown"
      ? "observe_pty"
      : status === "ready"
      ? "browser"
      : status === "failed" && portConflict
      ? "reconcile"
      : status === "failed" || status === "stopped" || status === "none"
      ? "launch"
      : "reconcile";
  return {
    status,
    url,
    foregroundGeneration,
    outputSequence,
    terminalBusy,
    portConflict,
    nextCapability,
  };
}

function localUrlOrigin(value: string): string | null {
  try {
    const embeddedUrls = extractLocalDevServerUrls(value);
    const url = new URL(embeddedUrls[embeddedUrls.length - 1] || value);
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function localDevServerUrlsShareOrigin(left: string, right: string): boolean {
  const leftOrigin = localUrlOrigin(left);
  const rightOrigin = localUrlOrigin(right);
  return Boolean(leftOrigin && rightOrigin && leftOrigin === rightOrigin);
}
