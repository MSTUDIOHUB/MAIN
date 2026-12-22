import type { beginCapsuleToolActivity } from "../../lib/capsuleLiveActivity";
import {
  isSystemPermissionArea, type ShellPermissionWatch, type SystemPermissionArea,
} from "../../lib/systemPermission";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

// Native reports cumulative paused time every four seconds. A lost channel
// may cost at most three missed reports, never an open-ended JS lease.
const MAX_UNCONFIRMED_MS = 12_000;

export function commandPermissionWait(
  owner: Parameters<typeof beginCapsuleToolActivity>[0],
  activity: ReturnType<typeof beginCapsuleToolActivity>,
  lifecycleDeadlineUnixMs: number | undefined,
  log?: RuntimeV2ExecutionPortsInput["logStoreEvent"],
) {
  const controller = new AbortController();
  let paused = 0;
  let area: SystemPermissionArea | null = null;
  let lastUpdate = 0;
  let closed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const start = Date.now();
  const onAbort = () => {
    controller.abort();
    endWait();
  };
  owner.signal.addEventListener("abort", onAbort, { once: true });
  if (owner.signal.aborted) onAbort();

  function transition(next: SystemPermissionArea | null) {
    if (area === next) return;
    const location = next ?? area;
    area = next;
    activity.systemPermission(next);
    try {
      log?.("runtime_v2_system_permission_wait", {
        turnId: owner.run.turnId, runId: owner.run.runId, commandKey: owner.commandKey,
        state: next ? "waiting" : "ended", area: location, pausedMs: paused,
      });
    } catch { /* Diagnostics never control dispatch. */ }
  }

  const watch: ShellPermissionWatch = {
    signal: controller.signal, lifecycleDeadlineUnixMs,
    update(value) {
      if (closed || controller.signal.aborted || !value || !Number.isSafeInteger(value.pausedMs) ||
          value.pausedMs < paused || value.pausedMs > Date.now() - start + 1_000 ||
          (value.waitingFor !== null && !isSystemPermissionArea(value.waitingFor))) return;
      lastUpdate = Date.now();
      paused = value.pausedMs;
      clearTimeout(expiry);
      if (value.waitingFor) expiry = setTimeout(endWait, MAX_UNCONFIRMED_MS);
      transition(value.waitingFor);
    },
  };
  function elapsedPause() {
    return paused + (area ? Math.min(MAX_UNCONFIRMED_MS, Math.max(0, Date.now() - lastUpdate)) : 0);
  }
  function endWait() {
    clearTimeout(expiry);
    paused = elapsedPause();
    transition(null);
  }
  return {
    watch, elapsedPause,
    cancel: onAbort,
    close() {
      closed = true;
      owner.signal.removeEventListener("abort", onAbort);
      endWait();
    },
  };
}
