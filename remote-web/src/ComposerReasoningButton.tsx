import { useEffect, useRef, useState } from "react";
import { ReasoningControlMenu } from "../../src/components/ReasoningControlMenu";
import type {
  LocalReasoningEffort,
  LocalReasoningMode,
  OpenAiReasoningEffort,
} from "../../src/lib/cloudProtocol";
import type { RemoteReasoningControlModel, RemoteSnapshotPayload } from "./protocol";
import type { SendAction } from "./useRemoteSession";

interface OptimisticReceipt {
  observed: RemoteReasoningControlModel;
  modelId: string;
  reasoningMode?: LocalReasoningMode;
  reasoningEffort?: LocalReasoningEffort | OpenAiReasoningEffort;
}

export function ComposerReasoningButton({
  snapshot,
  modelId,
  disabled,
  open,
  onOpenChange,
  send,
}: {
  snapshot: RemoteSnapshotPayload;
  modelId?: string;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  send: SendAction;
}) {
  const [receipt, setReceipt] = useState<OptimisticReceipt | null>(null);
  const controls = snapshot.reasoningControls;
  const serverControl = !controls?.length
    ? null
    : modelId
      ? controls.find((item) => item.modelId === modelId) ?? null
      : controls.find((item) => item.active) ?? null;
  const serverControlRef = useRef<RemoteReasoningControlModel | null>(serverControl);
  serverControlRef.current = serverControl;

  useEffect(() => {
    if (receipt && (!serverControl || receipt.observed !== serverControl)) {
      setReceipt(null);
    }
  }, [receipt, serverControl]);

  useEffect(() => {
    if (open && !serverControl) onOpenChange(false);
  }, [open, serverControl, onOpenChange]);

  if (!serverControl) return null;

  const target = snapshot.sessionTarget;
  const locked = !target || snapshot.isGenerating || snapshot.agentStatus === "running";
  const activeReceipt = receipt && receipt.observed === serverControl && receipt.modelId === serverControl.modelId
    ? receipt
    : null;

  async function submitUpdate(patch: {
    reasoningMode?: LocalReasoningMode;
    reasoningEffort?: LocalReasoningEffort | OpenAiReasoningEffort;
  }) {
    const observed = serverControlRef.current;
    if (locked || disabled || !target || !observed) return;
    setReceipt({
      observed,
      modelId: observed.modelId,
      reasoningMode: patch.reasoningMode,
      reasoningEffort: patch.reasoningEffort,
    });
    const ack = await send((commandId) => ({
      type: "set_reasoning_control",
      commandId,
      target,
      modelId: observed.modelId,
      ...(patch.reasoningMode !== undefined ? { reasoningMode: patch.reasoningMode } : {}),
      ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
    }));
    if (!ack?.ok) {
      setReceipt((current) => (current?.observed === observed ? null : current));
    }
  }

  const language = snapshot.language === "en" ? "en" : "zh";

  if (serverControl.kind === "local") {
    const currentMode = serverControl.reasoningMode;
    const currentEffort = serverControl.reasoningEffort;
    let displayMode = currentMode;
    let displayEffort = currentEffort;
    if (activeReceipt) {
      if (activeReceipt.reasoningEffort !== undefined && activeReceipt.reasoningMode === undefined) {
        displayEffort = activeReceipt.reasoningEffort as LocalReasoningEffort;
        displayMode = displayEffort === "auto"
          ? (currentMode === "off" ? "auto" : currentMode)
          : "on";
      } else if (activeReceipt.reasoningMode !== undefined && activeReceipt.reasoningEffort === undefined) {
        displayMode = activeReceipt.reasoningMode;
        displayEffort = displayMode === "auto" ? "auto" : currentEffort;
      } else if (activeReceipt.reasoningMode !== undefined && activeReceipt.reasoningEffort !== undefined) {
        displayMode = activeReceipt.reasoningMode;
        displayEffort = activeReceipt.reasoningEffort as LocalReasoningEffort;
      }
    }

    return (
      <ReasoningControlMenu
        language={language}
        open={open}
        disabled={locked}
        busy={disabled}
        commitOnRelease={true}
        onOpenChange={onOpenChange}
        control={{
          kind: "local",
          model: serverControl.model,
          reasoningMode: displayMode,
          reasoningEffort: displayEffort,
          advertisedLevels: serverControl.advertisedLevels,
          advertisedEfforts: serverControl.advertisedLevels,
          onSelectMode: (nextMode) => {
            if (nextMode === displayMode && (nextMode !== "auto" || displayEffort === "auto")) return;
            void submitUpdate({ reasoningMode: nextMode });
          },
          onSelectEffort: (nextEffort) => {
            if (nextEffort === displayEffort && (nextEffort === "auto" ? displayMode !== "off" : displayMode === "on")) return;
            void submitUpdate({ reasoningEffort: nextEffort });
          },
        }}
      />
    );
  }

  const displayCloudEffort = (activeReceipt?.reasoningEffort ?? serverControl.reasoningEffort) as OpenAiReasoningEffort;
  return (
    <ReasoningControlMenu
      language={language}
      open={open}
      disabled={locked}
      busy={disabled}
      commitOnRelease={true}
      onOpenChange={onOpenChange}
      control={{
        kind: serverControl.kind,
        model: serverControl.model,
        reasoningEffort: displayCloudEffort,
        onSelectEffort: (nextEffort) => {
          if (nextEffort === displayCloudEffort) return;
          void submitUpdate({ reasoningEffort: nextEffort });
        },
      }}
    />
  );
}
