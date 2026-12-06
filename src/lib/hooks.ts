import { readFile } from "./ipc";

export type HookEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse";

export interface HookDefinition {
  id: string;
  event: HookEvent;
  command: string;
  enabled: boolean;
  timeoutMs?: number;
  description?: string;
}

export interface HooksConfig {
  path: string | null;
  hooks: Record<HookEvent, HookDefinition[]>;
  loadedAt: number;
}

export interface HookExecutionRecord {
  id: string;
  event: HookEvent;
  hookId: string;
  command: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  status: "success" | "error" | "blocked" | "denied" | "timeout";
  stdout: string;
  stderr: string;
  exitCode: number;
  additionalContext?: string;
  reason?: string;
}

const EMPTY_HOOKS: Record<HookEvent, HookDefinition[]> = {
  SessionStart: [],
  UserPromptSubmit: [],
  PreToolUse: [],
  PostToolUse: [],
};

function normalizeHookEvent(input: string): HookEvent | null {
  if (
    input === "SessionStart" ||
    input === "UserPromptSubmit" ||
    input === "PreToolUse" ||
    input === "PostToolUse"
  ) {
    return input;
  }
  return null;
}

function normalizeHookDefinition(
  event: HookEvent,
  raw: unknown,
  index: number,
): HookDefinition | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const command = String(candidate.command ?? "").trim();
  if (!command) return null;

  const id = String(candidate.id ?? `${event.toLowerCase()}-${index + 1}`).trim();
  return {
    id,
    event,
    command,
    enabled: candidate.enabled !== false,
    ...(typeof candidate.timeoutMs === "number"
      ? { timeoutMs: candidate.timeoutMs }
      : {}),
    ...(typeof candidate.description === "string" && candidate.description.trim()
      ? { description: candidate.description.trim() }
      : {}),
  };
}

export async function loadHooksConfig(workspace: string): Promise<HooksConfig> {
  if (!workspace.trim()) {
    return { path: null, hooks: EMPTY_HOOKS, loadedAt: Date.now() };
  }

  try {
    const raw = await readFile(".MAIN/hooks.json", workspace);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const hooksNode =
      parsed && typeof parsed.hooks === "object" && parsed.hooks !== null
        ? (parsed.hooks as Record<string, unknown>)
        : {};

    const hooks: Record<HookEvent, HookDefinition[]> = {
      SessionStart: [],
      UserPromptSubmit: [],
      PreToolUse: [],
      PostToolUse: [],
    };

    for (const [eventName, eventValue] of Object.entries(hooksNode)) {
      const event = normalizeHookEvent(eventName);
      if (!event || !Array.isArray(eventValue)) continue;
      hooks[event] = eventValue
        .map((value, index) => normalizeHookDefinition(event, value, index))
        .filter((value): value is HookDefinition => Boolean(value));
    }

    return {
      path: ".MAIN/hooks.json",
      hooks,
      loadedAt: Date.now(),
    };
  } catch {
    return {
      path: null,
      hooks: EMPTY_HOOKS,
      loadedAt: Date.now(),
    };
  }
}
