import { IconShield } from "../../src/components/Icons";
import { iconLabel } from "./iconLabel";
import type { RemoteSnapshotPayload } from "./protocol";
import type { SendAction } from "./useRemoteSession";

export function autoReviewDescription(zh: boolean) {
  return zh
    ? "自动审查会批准本会话授权范围内的操作。桌面控制和破坏性操作每次单独审批。"
    : "Auto Review approves eligible actions within this session’s allowed scopes. Desktop control and destructive actions require approval each time.";
}

export function AutoReviewButton({ snapshot, disabled, send }: {
  snapshot: RemoteSnapshotPayload;
  disabled: boolean;
  send: SendAction;
}) {
  const { sessionTarget: target, autoReview } = snapshot;
  const zh = snapshot.language === "zh";
  const title = !target
    ? (zh ? "请先选择会话" : "Select a session first")
    : autoReview === undefined
    ? (zh ? "请更新电脑端 MAIN 以使用自动审查开关" : "Update MAIN on the computer to toggle Auto Review")
    : !autoReview
    ? (zh ? "当前会话的自动审查不可用" : "Auto Review is unavailable for this session")
    : autoReview.locked
    ? (zh
      ? "自动审查已在本轮启用，可在本轮结束后修改。桌面控制和破坏性操作每次单独审批。"
      : "Auto Review is active for this run and can be changed after it stops. Desktop control and destructive actions require approval each time.")
    : autoReviewDescription(zh);
  const toggle = () => {
    if (disabled || !target || !autoReview || autoReview.locked) return;
    const enabled = !autoReview.enabled;
    if (enabled && !window.confirm(zh
      ? "要为本会话开启自动审查吗？MAIN 会自动批准授权范围内的文件修改、命令、本地读取、MCP 动作和浏览器验证。桌面控制和破坏性操作每次单独审批。"
      : "Turn on Auto Review for this session? MAIN will approve eligible file changes, commands, local file reads, MCP actions, and browser validation. Desktop control and destructive actions require approval each time.")) return;
    void send(commandId => ({
      type: "set_auto_review", commandId, target, enabled, ...(enabled ? { confirmed: true as const } : {}),
    }));
  };
  return (
    <button type="button" data-testid="composer-auto-review-toggle"
      className={`panel-tab-icon-button remote-auto-review${autoReview?.enabled ? " is-active" : ""}`}
      {...iconLabel(title)} aria-pressed={autoReview?.enabled === true}
      disabled={disabled || !target || !autoReview || autoReview.locked} onClick={toggle}>
      <IconShield className="icon" aria-hidden="true" />
    </button>
  );
}
