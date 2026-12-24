import { useEffect, useState } from "react";
import {
  normalizeCloudProtocol,
  normalizeLocalReasoningEffort,
  normalizeLocalReasoningMode,
  normalizeOpenAiReasoningEffort,
  resolveEffectiveCloudApiFormat,
  type LocalReasoningEffort,
  type LocalReasoningMode,
  type OpenAiReasoningEffort,
} from "../lib/cloudProtocol";
import {
  ensureOmlxReasoningCapabilities,
  getCachedOmlxReasoningCapabilities,
  subscribeOmlxReasoningCapabilities,
} from "../lib/omlxReasoningCapabilities";
import { resolveOpenAiCloudCapabilities } from "../lib/openAiChatReplay";
import { useAppStore } from "../store/useAppStore";
import { ReasoningControlMenu } from "./ReasoningControlMenu";
import "./ComposerReasoningMenu.css";

export default function ComposerReasoningMenu({
  language,
  open,
  disabled,
  onOpenChange,
  onOpenSettings,
}: {
  language: "zh" | "en";
  open: boolean;
  disabled?: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenSettings: (tab: "local" | "cloud") => void;
}) {
  const activeProfile = useAppStore((s) => s.config.activeProfile);
  const localProvider = useAppStore((s) => s.config.local.provider);
  const localEndpoint = useAppStore((s) => s.config.local.endpoint);
  const localModel = useAppStore((s) => s.config.local.model);
  const localApiKey = useAppStore((s) => s.config.local.apiKey);
  const rawLocalMode = useAppStore((s) => s.config.local.reasoningMode);
  const rawLocalEffort = useAppStore((s) => s.config.local.reasoningEffort);
  const cloud = useAppStore((s) => s.config.cloud);
  const cloudServers = useAppStore((s) => s.config.cloudServers);
  const activeCloudServerId = useAppStore((s) => s.config.activeCloudServerId);
  const cloudExperimentalLoginEnabled = useAppStore((s) => s.config.cloudExperimentalLoginEnabled);
  const setConfig = useAppStore((s) => s.setConfig);

  const isLocal = activeProfile === "local";
  const isOmlxLocal = isLocal && localProvider === "OMLX";
  const [omlxCapabilities, setOmlxCapabilities] = useState(() =>
    isOmlxLocal ? getCachedOmlxReasoningCapabilities(localEndpoint, localApiKey) : {},
  );

  useEffect(() => {
    if (!isOmlxLocal) {
      setOmlxCapabilities({});
      return;
    }
    const sync = () => {
      setOmlxCapabilities(getCachedOmlxReasoningCapabilities(localEndpoint, localApiKey));
    };
    sync();
    return subscribeOmlxReasoningCapabilities(sync);
  }, [isOmlxLocal, localEndpoint, localApiKey]);

  useEffect(() => {
    if (!open || !isOmlxLocal) return;
    void ensureOmlxReasoningCapabilities(localEndpoint, localApiKey);
  }, [open, isOmlxLocal, localEndpoint, localApiKey]);

  const activeCloudServer = !isLocal
    ? cloudServers?.find((server) => server.id === activeCloudServerId) ?? cloud
    : null;
  const cloudAuthMode = cloudExperimentalLoginEnabled === true && activeCloudServer?.auth?.mode
    ? activeCloudServer.auth.mode
    : "api_key";
  const cloudProtocol = activeCloudServer ? normalizeCloudProtocol(activeCloudServer.protocol) : "openai";
  const cloudApiFormat = activeCloudServer
    ? resolveEffectiveCloudApiFormat({
        protocol: activeCloudServer.protocol,
        apiFormat: activeCloudServer.apiFormat,
        authMode: cloudAuthMode,
      })
    : "chat_completions";
  const cloudSupportsResponses = !!activeCloudServer && cloudProtocol === "openai" && cloudApiFormat === "responses";
  const cloudCapabilities = activeCloudServer
    ? resolveOpenAiCloudCapabilities({
        baseUrl: activeCloudServer.endpoint || "",
        apiProtocol: cloudProtocol,
        apiFormat: cloudApiFormat,
        authMode: cloudAuthMode,
        tokenRef: activeCloudServer.auth?.tokenRef,
        apiKey: activeCloudServer.apiKey || "",
        customHeaders: activeCloudServer.customHeaders || "",
        provider: activeCloudServer.provider || "",
        model: activeCloudServer.model || "",
      })
    : null;
  const cloudSupportsKimi = !!activeCloudServer && cloudCapabilities?.reasoningControl === "kimi_reasoning_effort";
  const showMenu = isLocal || cloudSupportsResponses || cloudSupportsKimi;

  useEffect(() => {
    if (open && !showMenu) onOpenChange(false);
  }, [open, showMenu, onOpenChange]);

  if (!showMenu) return null;

  function setLocalMode(nextMode: LocalReasoningMode) {
    setConfig((prev) => ({
      ...prev,
      local: {
        ...prev.local,
        reasoningMode: nextMode,
        ...(nextMode === "auto" ? { reasoningEffort: "auto" } : {}),
      },
    }));
  }

  function setLocalEffort(nextEffort: LocalReasoningEffort) {
    setConfig((prev) => {
      const currentMode = normalizeLocalReasoningMode(prev.local.reasoningMode);
      return {
        ...prev,
        local: {
          ...prev.local,
          reasoningEffort: nextEffort,
          reasoningMode: nextEffort === "auto"
            ? (currentMode === "off" ? "auto" : currentMode)
            : "on",
        },
      };
    });
  }

  function setCloudEffort(nextEffort: OpenAiReasoningEffort) {
    setConfig((prev) => ({
      ...prev,
      cloud: {
        ...prev.cloud,
        reasoningEffort: nextEffort,
      },
      cloudServers: Array.isArray(prev.cloudServers)
        ? prev.cloudServers.map((server) =>
            server.id === prev.activeCloudServerId
              ? { ...server, reasoningEffort: nextEffort }
              : server,
          )
        : prev.cloudServers,
    }));
  }

  if (isLocal) {
    const trimmedLocalModel = String(localModel || "").trim();
    const selectedCapability = isOmlxLocal ? omlxCapabilities[trimmedLocalModel] : undefined;
    const advertisedLevels = selectedCapability
      ? (selectedCapability.reasoningLevels.length > 0
          ? selectedCapability.reasoningLevels
          : selectedCapability.reasoningEfforts)
      : [];
    const advertisedEfforts = selectedCapability?.reasoningEfforts ?? [];

    return (
      <ReasoningControlMenu
        language={language}
        open={open}
        disabled={disabled}
        onOpenChange={onOpenChange}
        onOpenSettings={onOpenSettings}
        control={{
          kind: "local",
          model: trimmedLocalModel,
          reasoningMode: normalizeLocalReasoningMode(rawLocalMode),
          reasoningEffort: normalizeLocalReasoningEffort(rawLocalEffort),
          advertisedLevels,
          advertisedEfforts,
          onSelectMode: setLocalMode,
          onSelectEffort: setLocalEffort,
        }}
      />
    );
  }

  const rawCloudEffort = normalizeOpenAiReasoningEffort(activeCloudServer?.reasoningEffort);
  return (
    <ReasoningControlMenu
      language={language}
      open={open}
      disabled={disabled}
      onOpenChange={onOpenChange}
      onOpenSettings={onOpenSettings}
      control={{
        kind: cloudSupportsResponses ? "openai_responses" : "kimi_reasoning_effort",
        model: String(activeCloudServer?.model || "").trim(),
        reasoningEffort: cloudSupportsKimi && rawCloudEffort === "none" ? "low" : rawCloudEffort,
        onSelectEffort: setCloudEffort,
      }}
    />
  );
}
