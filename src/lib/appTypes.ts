import type {
  CloudToolProtocol,
  LocalReasoningEffort,
  LocalReasoningMode,
  ReasoningDisplayMode,
} from "./cloudProtocol";
import type { CloudProfileConfig, CloudServerConfig } from "./cloudServers";
import type {
  McpRoutingConfig,
  PromptLanguageStrategy,
  ToolPermissionPolicy,
} from "./toolCapabilities";
import type { EventStreamMode, ToolFeedbackFormat } from "./turnEvents";
import type { ResponseLanguagePolicy } from "./workflowModels";
import type { GithubSkillSource } from "./githubSkillSource";
import type { BlackThemeConfig, ThemeVariantConfig } from "./themePresets";
import type { WebSearchAppConfig } from "./networkRead";

export type Lang = "en" | "zh";

export type ThemeMode = "system" | "light" | "dark" | "black";

export type { BlackThemeConfig, ThemeVariantConfig };

export type ThemeKey =
  | "blue"
  | "purple"
  | "green"
  | "yellow"
  | "rose"
  | "hermesOrange"
  | "tiffanyBlue";

export type SkillInvocationMode = "auto" | "manual" | "disabled";

export interface Skill {
  id: string;
  name: string;
  desc: string;
  content: string;
  active: boolean;
  isBuiltIn?: boolean;
  type?: "instruction" | "tool" | "package";
  toolParameters?: string;
  packagePath?: string;
  /** Immutable app-managed payload; never an arbitrary file-system root. */
  packageStorage?: { kind: "global"; packageId: string };
  /** Verified public repository/ref used for explicit manual update checks. */
  githubSource?: GithubSkillSource;
  entryPoint?: string;
  /** All Skill entries owned by one imported archive. */
  entryPoints?: string[];
  /** User choices for exact package-relative entries. Other entries inherit the package default. */
  packageEntryModes?: Record<string, SkillInvocationMode>;
  workspaceScope?: string | null;
  /** False keeps the Skill available for explicit activation while hiding it
   * from model-driven matching. Mirrors agents/openai.yaml semantics. */
  allowImplicitInvocation?: boolean;
}

export interface LocalConfig {
  /** Local image weights used only by opted-in skills. */
  imageModel?: string;
  provider: string;
  endpoint: string;
  model: string;
  contextLimit: number;
  apiKey: string;
  toolProtocol?: CloudToolProtocol;
  reasoningMode?: LocalReasoningMode;
  reasoningEffort?: LocalReasoningEffort;
  /** Optional total provider-request capacity. MAIN reserves one request for
   * the parent before exposing the remainder to bounded child work. */
  maxActiveRequests?: number;
}

export type CloudConfig = CloudProfileConfig;
export type { CloudServerConfig };

export interface AppConfig {
  language: Lang;
  responseLanguagePolicy: ResponseLanguagePolicy;
  theme: ThemeKey;
  themeMode: ThemeMode;
  lightTheme?: ThemeVariantConfig;
  darkTheme?: ThemeVariantConfig;
  blackTheme?: BlackThemeConfig;
  appIconVariant: "light" | "dark";
  workflowMode: "chat" | "edit" | "plan";
  promptLanguageStrategy: PromptLanguageStrategy;
  toolPermissionPolicy: ToolPermissionPolicy;
  mcpRouting: McpRoutingConfig;
  unityOfficialMcpEnabled: boolean;
  instructionsEnabled: boolean;
  hooksEnabled: boolean;
  activeProfile: "local" | "cloud";
  experimentalOmlxFirstResponse?: boolean;
  chatFontSize: number;
  sidebarFontSize: number;
  chatWidth: "auto" | number;
  sessionRecordingEnabled: boolean;
  debugRecordFullTurnProcess: boolean;
  reasoningDisplay: ReasoningDisplayMode;
  showLocalReasoningDetails?: boolean;
  adaptiveReasoningRecovery?: boolean;
  allowReasoningEffortFallback?: boolean;
  eventStreamMode: EventStreamMode;
  toolFeedbackFormat: ToolFeedbackFormat;
  local: LocalConfig;
  cloud: CloudConfig;
  cloudServers: CloudServerConfig[];
  activeCloudServerId: string;
  cloudExperimentalLoginEnabled: boolean;
  webSearch: WebSearchAppConfig;
  workspace: string;
}
