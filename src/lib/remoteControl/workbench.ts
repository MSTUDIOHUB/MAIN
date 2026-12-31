import type { RemoteTaskBlock } from "./protocol";
import type { EngineManualPresetId } from "../engineManualDetails";
import type { SkillPickerItem } from "../skillPickerInput";
import type { SkillInvocationMode } from "../appTypes";

// Deliberately narrow wire DTOs. Do not expose IPC names, the Zustand store,
// absolute attachment paths, credentials or executable Canvas tool arguments.
export interface RemoteFile {
  name: string;
  directory: boolean;
}
export interface RemoteEngineManualBinding {
  selected: EngineManualPresetId | null;
  paused: EngineManualPresetId | null;
}
export interface RemoteEngineManualPreset {
  presetId: EngineManualPresetId;
  name: string;
  documentationVersion?: string | null;
  releaseChannel?: string | null;
  indexed: boolean;
}
export interface RemoteNote {
  id: string;
  title: string;
  kind: string;
  x: number;
  y: number;
  markdown?: string;
  path?: string;
}
export interface RemotePackageSkill {
  reference: string;
  name: string;
  description: string;
  mode: SkillInvocationMode;
  authorAllowsAuto: boolean;
  overridden: boolean;
  unavailable?: boolean;
}
export type RemoteWorkbenchAction =
  | { kind: "engineManual" }
  | { kind: "engineManual"; presetId: EngineManualPresetId | null; expected: RemoteEngineManualBinding }
  | { kind: "history"; before?: number }
  | { kind: "message"; taskId: number }
  | { kind: "revert"; taskId: number; turnId?: string; path: string }
  | { kind: "list"; path: string }
  | { kind: "read"; path: string; line?: number; char?: number; version?: string }
  | { kind: "git"; operation: "status" | "suggest" | "commit" | "branch" | "push"; value?: string; version?: string }
  | { kind: "gitDiff"; path: string }
  | { kind: "terminal"; operation: "read" | "open" | "input" | "resize" | "close"; cols?: number; rows?: number; text?: string; offset?: number; pid?: number }
  | { kind: "agents"; stopId?: string; runId?: string; stopAll?: true; clearEnded?: true }
  | { kind: "canvas"; id?: string; edit?: { revision: number; name: string; nodes: RemoteNote[] } }
  | { kind: "skills"; toggleId?: string; enabled?: boolean; openPackageId?: string;
      change?: { reference: string; mode: SkillInvocationMode | null } }
  | { kind: "skillPicker" }
  | { kind: "knowledge"; toggleId?: string; enabled?: boolean; create?: string; rebuildId?: string }
  | { kind: "settings"; language?: "zh" | "en" };

export type RemoteWorkbenchResult =
  | ({ kind: "engineManual"; presets: RemoteEngineManualPreset[] } & RemoteEngineManualBinding)
  | { kind: "history"; blocks: RemoteTaskBlock[]; more: boolean }
  | { kind: "message"; text: string }
  | { kind: "revert"; message: string }
  | { kind: "list"; path: string; files: RemoteFile[] }
  | { kind: "read"; path: string; text: string; line: number; total: number; nextLine?: number | null; nextChar?: number | null; version: string; image?: string }
  | { kind: "git"; branch: string; upstream: string; ahead: number; behind: number; changed: number; files: { path: string; status: string }[]; version: string; suggestion?: string }
  | { kind: "gitDiff"; path: string; patch: string }
  | { kind: "terminal"; running: boolean; pid?: number; text: string; offset: number; reset: boolean }
  | { kind: "agents"; agents: { id: string; runId?: string; turnId?: string; name: string; objective: string;
      status: string; statusLabel?: string; progress?: string; summary: string; active: boolean }[] }
  | { kind: "canvas"; boards: { id: string; name: string }[]; board?: { id: string; name: string; revision: number; nodes: RemoteNote[]; edges: { source: string; target: string }[] } }
  | { kind: "skills" | "knowledge"; entries: { id: string; name: string; description: string; enabled: boolean; indexRevision?: string;
      isPackage?: boolean; packageEntries?: RemotePackageSkill[] }[] }
  | { kind: "skillPicker"; entries: SkillPickerItem[] }
  | { kind: "settings"; entries: { name: string; value: string }[] };
