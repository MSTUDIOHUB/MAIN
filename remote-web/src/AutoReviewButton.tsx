import { permissionCopy, SessionPermissionMenu, type PermissionMode } from "../../src/components/SessionPermissionMenu";
import type { RemoteSnapshotPayload } from "./protocol";
import type { SendAction } from "./useRemoteSession";

export function autoReviewDescription(zh: boolean) {
  return zh
    ? "自动审查会批准本会话授权范围内的操作。桌面控制和破坏性操作每次单独审批。"
    : "Auto Review approves eligible actions within this session’s allowed scopes. Desktop control and destructive actions require approval each time.";
}

export function AutoReviewButton({ snapshot, disabled, send, open, onOpenChange }: {
  snapshot: RemoteSnapshotPayload;
  disabled: boolean;
  send: SendAction;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { sessionTarget: target, autoReview } = snapshot;
  const zh = snapshot.language === "zh";
  const lang = zh ? "zh" : "en";
  const text = permissionCopy[lang];
  const globalChat = Boolean(snapshot.workspace.global);
  const mode: PermissionMode = autoReview?.fullAccess ? "full" : autoReview?.enabled ? "auto" : "default";
  const running = Boolean(autoReview?.fullAccessLocked || snapshot.isGenerating || snapshot.agentStatus === "running");
  const disabledReason = !target
    ? (zh ? "请先选择会话" : "Select a session first")
    : autoReview === undefined
    ? (zh ? "请更新电脑端 MAIN 以使用会话权限开关" : "Update MAIN on the computer to manage session permissions")
    : !autoReview
    ? (zh ? "当前会话的权限开关不可用" : "Session permissions are unavailable for this session")
    : autoReview.locked
    ? text.locked
    : disabled ? (zh ? "正在等待电脑端响应" : "Waiting for the computer") : undefined;
  function choose(next: PermissionMode) {
    if (disabled || !target || !autoReview || next === mode || autoReview.locked) return;
    if ((running || autoReview.fullAccessLocked) && (next === "full" || mode === "full")) return;
    const needsConfirm = next === "full" || (next === "auto" && mode === "default");
    if (needsConfirm) {
      const prompt = [
        next === "full" ? text.fullConfirm : (globalChat ? text.globalAutoConfirm : text.autoConfirm),
        next === "full" && globalChat && text.globalFolder,
        text.review,
      ].filter(Boolean).join("\n\n");
      if (!window.confirm(prompt)) return;
    }
    const enabled = next !== "default";
    void send(commandId => ({
      type: "set_auto_review",
      commandId,
      target,
      enabled,
      ...(next === "full" ? { fullAccess: true as const } : {}),
      ...(needsConfirm ? { confirmed: true as const } : {}),
    }));
  }
  return (
    <SessionPermissionMenu
      language={lang}
      mode={mode}
      globalChat={globalChat}
      running={running}
      remote
      disabledReason={disabledReason}
      open={open}
      onOpenChange={onOpenChange}
      onSelect={choose}
    />
  );
}
