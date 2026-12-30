import type { AppConfig, LocalConfig } from "./appTypes";import {
  normalizeCloudProtocol,
  normalizeCloudToolProtocol,
  getDefaultLocalProviderEndpoint,
  normalizeLocalToolProtocol,
  resolveEffectiveCloudApiFormat,
} from "./cloudProtocol";
import {
  createDefaultCloudConfig,
  getDefaultCloudEndpoint,
} from "./cloudServers";
import {
  createDefaultMcpRoutingConfig,
  createDefaultToolPermissionPolicy,
} from "./toolCapabilities";
import { getDefaultBlackThemeConfig, getDefaultThemeVariantConfig } from "./themePresets";
import { DEFAULT_SIDEBAR_FONT_SIZE } from "./sidebarLayout";
import { createDefaultWebSearchAppConfig } from "./networkRead";

export const CLOUD_EXPERIMENTAL_LOGIN_AVAILABLE = false;

export const DEFAULT_LOCAL_CONFIG: LocalConfig = {
  provider: "OMLX",
  endpoint: getDefaultLocalProviderEndpoint("OMLX"),
  model: "",
  contextLimit: 16384,
  apiKey: "",
  toolProtocol: "auto",
  reasoningMode: "auto",
  reasoningEffort: "auto",
};

export function createDefaultAppConfig(): AppConfig {
  return {
    language: "zh",
    responseLanguagePolicy: "follow_input_language",
    theme: "purple",
    themeMode: "dark",
    lightTheme: getDefaultThemeVariantConfig("light"),
    darkTheme: getDefaultThemeVariantConfig("dark"),
    blackTheme: getDefaultBlackThemeConfig(),
    appIconVariant: "dark",
    workflowMode: "chat",
    promptLanguageStrategy: "english_core_localized_output",
    toolPermissionPolicy: createDefaultToolPermissionPolicy(),
    mcpRouting: createDefaultMcpRoutingConfig(),
    unityOfficialMcpEnabled: false,
    instructionsEnabled: true,
    hooksEnabled: true,
    activeProfile: "local",
    experimentalOmlxFirstResponse: false,
    chatFontSize: 13,
    sidebarFontSize: DEFAULT_SIDEBAR_FONT_SIZE,
    chatWidth: "auto",
    sessionRecordingEnabled: true,
    debugRecordFullTurnProcess: false,
    reasoningDisplay: "hidden",
    showLocalReasoningDetails: false,
    adaptiveReasoningRecovery: true,
    allowReasoningEffortFallback: false,
    eventStreamMode: "dual",
    toolFeedbackFormat: "envelope_v1",
    local: { ...DEFAULT_LOCAL_CONFIG },
    cloud: createDefaultCloudConfig(),
    cloudServers: [],
    activeCloudServerId: "",
    cloudExperimentalLoginEnabled: CLOUD_EXPERIMENTAL_LOGIN_AVAILABLE,
    webSearch: createDefaultWebSearchAppConfig(),
    workspace: "",
  };
}

export function normalizeRuntimeLaneToken(value: unknown): string {
  const compacted = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[|\s]+/g, "_");
  return compacted || "-";
}

function normalizeRuntimeLaneEndpoint(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "-";
  try {
    const endpoint = new URL(raw);
    const pathname = endpoint.pathname.replace(/\/+$/, "");
    return normalizeRuntimeLaneToken(
      `${endpoint.protocol}//${endpoint.host}${pathname}`,
    );
  } catch {
    // An invalid endpoint cannot carry traffic. Keep its lane isolated from
    // valid endpoints without retaining arbitrary userinfo/query text in
    // observable coordinator keys or debug events.
    return "invalid_endpoint";
  }
}

export function resolveRuntimeLaneKey(config: Partial<AppConfig> | null | undefined): string {
  const activeProfile = config?.activeProfile === "cloud" ? "cloud" : "local";
  if (activeProfile === "local") {
    const localProvider =
      typeof config?.local?.provider === "string" && config.local.provider.trim()
        ? config.local.provider
        : DEFAULT_LOCAL_CONFIG.provider;
    const localModel =
      typeof config?.local?.model === "string" && config.local.model.trim()
        ? config.local.model
        : DEFAULT_LOCAL_CONFIG.model;
    const localEndpoint =
      typeof config?.local?.endpoint === "string" &&
        config.local.endpoint.trim()
        ? config.local.endpoint
        : DEFAULT_LOCAL_CONFIG.endpoint;
    const localToolProtocol = normalizeLocalToolProtocol(config?.local?.toolProtocol, localProvider);
    return [
      "profile=local",
      `provider=${normalizeRuntimeLaneToken(localProvider)}`,
      `endpoint=${normalizeRuntimeLaneEndpoint(localEndpoint)}`,
      `model=${normalizeRuntimeLaneToken(localModel)}`,
      `tool=${normalizeRuntimeLaneToken(localToolProtocol)}`,
      "protocol=local",
      "api_format=chat_completions",
    ].join("|");
  }

  const activeCloud = config?.cloudServers?.find(
    (server) => server.id === config.activeCloudServerId,
  ) || config?.cloud;
  const cloudProtocolInput =
    typeof activeCloud?.protocol === "string"
      ? activeCloud.protocol
      : "openai";
  const cloudExperimentalLoginEnabled =
    CLOUD_EXPERIMENTAL_LOGIN_AVAILABLE && config?.cloudExperimentalLoginEnabled === true;
  const cloudAuthMode = cloudExperimentalLoginEnabled
    ? activeCloud?.auth?.mode ?? "api_key"
    : "api_key";
  const cloudApiFormat = resolveEffectiveCloudApiFormat({
    protocol: cloudProtocolInput,
    apiFormat:
      typeof activeCloud?.apiFormat === "string"
        ? activeCloud.apiFormat
        : "chat_completions",
    authMode: cloudAuthMode,
  });
  const cloudProvider =
    typeof activeCloud?.provider === "string" && activeCloud.provider.trim()
      ? activeCloud.provider
      : "OpenAI";
  const cloudModel =
    typeof activeCloud?.model === "string" && activeCloud.model.trim()
      ? activeCloud.model
      : "";
  const cloudEndpoint =
    typeof activeCloud?.endpoint === "string" && activeCloud.endpoint.trim()
      ? activeCloud.endpoint
      : getDefaultCloudEndpoint(normalizeCloudProtocol(cloudProtocolInput));
  const cloudToolProtocol = normalizeCloudToolProtocol(activeCloud?.toolProtocol);
  const cloudProtocol = normalizeCloudProtocol(cloudProtocolInput);
  return [
    "profile=cloud",
    `provider=${normalizeRuntimeLaneToken(cloudProvider)}`,
    `endpoint=${normalizeRuntimeLaneEndpoint(cloudEndpoint)}`,
    `model=${normalizeRuntimeLaneToken(cloudModel)}`,
    `tool=${normalizeRuntimeLaneToken(cloudToolProtocol)}`,
    `protocol=${normalizeRuntimeLaneToken(cloudProtocol)}`,
    `api_format=${normalizeRuntimeLaneToken(cloudApiFormat)}`,
    `auth=${normalizeRuntimeLaneToken(cloudAuthMode)}`,
  ].join("|");
}
