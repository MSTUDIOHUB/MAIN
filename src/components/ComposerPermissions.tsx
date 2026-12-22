import { useLayoutEffect, useRef, useState } from "react";
import { safeConfirmAsync } from "../lib/safeConfirm";
import { resolveSessionRuntimeKey } from "../lib/sessionTypes";
import { resolveActiveSessionPlanLifecycleEpoch, useAppStore, type AppState } from "../store/useAppStore";
import { permissionCopy, SessionPermissionMenu, type PermissionMode } from "./SessionPermissionMenu";

function permissionOwner(state: AppState) {
  const key = resolveSessionRuntimeKey(state.currentWorkspace, state.currentSessionId);
  const epoch = resolveActiveSessionPlanLifecycleEpoch(state, key) ??
    (state.planLifecycle?.sessionKey === key ? state.planLifecycle.sessionEpoch : null);
  return JSON.stringify([state.currentWorkspace, key, epoch, state.currentTurnId, state.autoApproveTools, state.fullAccess]);
}

export default function ComposerPermissions({ language, globalChat, running, autoReview, onToggleAutoApprove, onOpen }: {
  language: "zh" | "en";
  globalChat: boolean;
  running: boolean;
  autoReview: boolean;
  onToggleAutoApprove: (enabled: boolean) => void;
  onOpen: () => void;
}) {
  const fullAccess = useAppStore(state => state.fullAccess);
  const setFullAccess = useAppStore(state => state.setFullAccess);
  const mode: PermissionMode = fullAccess ? "full" : autoReview ? "auto" : "default";
  const text = permissionCopy[language];
  const autoConfirm = globalChat ? text.globalAutoConfirm : text.autoConfirm;
  const [open, setOpen] = useState(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function choose(next: PermissionMode) {
    if (next === mode || (running && (autoReview || next === "full"))) return;
    if (next === "full" || (next === "auto" && mode === "default")) {
      const owner = permissionOwner(useAppStore.getState());
      const confirmed = await safeConfirmAsync(
        [
          next === "full" ? text.fullConfirm : autoConfirm,
          next === "full" && globalChat && text.globalFolder,
          text.review,
        ].filter(Boolean).join("\n\n"),
        { source: "Composer", action: next === "full" ? "enable_full_access" : "toggle_auto_review" },
      );
      // Native confirmation may resolve after a workspace or session switch.
      if (!confirmed || !mounted.current || permissionOwner(useAppStore.getState()) !== owner) return;
    }
    if (next === "full") setFullAccess(true);
    else onToggleAutoApprove(next === "auto");
  }

  return (
    <SessionPermissionMenu
      language={language} mode={mode} globalChat={globalChat} running={running}
      disabledReason={running && autoReview ? text.locked : undefined}
      open={open} onOpenChange={next => { if (next) onOpen(); setOpen(next); }}
      onSelect={choose}
    />
  );
}
