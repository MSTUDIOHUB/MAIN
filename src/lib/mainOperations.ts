/** One canonical vocabulary shared by preflight, the tool adapter and
 * acceptance. Instructions describe requirements, never an approval. */
const WORKSPACE_PANELS = ["files", "plan", "diff", "terminal", "subagents"] as const;
const GLOBAL_PANELS = ["skills", "settings", "knowledge", "main"] as const;
export const MAIN_PANELS = [...WORKSPACE_PANELS, ...GLOBAL_PANELS] as const;
const PANEL_NAMES: Record<typeof MAIN_PANELS[number], readonly [string, string]> = {
  files: ["文件", "Files"], plan: ["计划", "Plan"], diff: ["变更比对", "Diff"],
  terminal: ["集成终端", "Terminal"], subagents: ["子智能体", "Subagents"],
  skills: ["技能", "Skills"], settings: ["系统设置", "Settings"],
  knowledge: ["知识库", "Knowledge"], main: ["主界面", "Main"],
};
export function mainPanels(inWorkspace: boolean): readonly string[] {
  return inWorkspace ? MAIN_PANELS : GLOBAL_PANELS;
}
export const MAIN_PREFERENCES = {
  themeMode: ["system", "light", "dark", "black"],
  language: ["en", "zh"],
  webSearchEnabled: [true, false],
  preferSubagents: [true, false],
} as const;

// Each operation is a narrow host command. These keys are also the arguments
// displayed to a reviewer. There is deliberately no generic store/path setter.
function control(zh: string, en: string, description: string, required: string[], optional: string[] = [], review = false, workspaceRequired = false) {
  return { zh, en, description, required, fields: [...required, ...optional], review, workspaceRequired };
}
const ownerFields = ["session_id", "session_epoch"];
export const MAIN_CONTROL_CATALOG = {
  new_session: control("新建空会话", "New session", "Create an empty MAIN conversation. Foreground callers open it unless activate is false. To delegate work use create_workspace_session.", [], ["title", "activate"]),
  rename_session: control("重命名会话", "Rename session", "Rename this conversation or the specified session.", ["title"], ownerFields),
  fork_session: control("分叉会话", "Fork session", "Create an independent conversation from the given session and optional turn. Use activate to switch.", [], [...ownerFields, "turn_id", "activate"]),
  switch_session: control("切换会话", "Switch session", "Show the selected conversation in MAIN.", ownerFields),
  delete_session: control("删除会话", "Delete session", "Delete one idle, non-foreground conversation after review.", [...ownerFields, "storage_revision"], [], true),
  guide_run: control("引导会话", "Guide run", "Guide a running task in another session using the exact live run identity.", [...ownerFields, "turn_id", "run_id", "attempt_id", "message"], [], true, true),
  queue_message: control("排队发送消息", "Queue message", "Queue an instruction for another conversation. Acceptance does not mean completion.", [...ownerFields, "message"], [], true, true),
  set_model: control("切换模型", "Switch model", "Select an existing model profile for future turns.", ["model_id"], [], true),
  set_reasoning: control("调整推理强度", "Set reasoning", "Change a configured model's reasoning mode or effort for future turns.", ["model_id"], ["reasoning_mode", "reasoning_effort"], true),
  set_preference: control("调整偏好设置", "Change preference", "Set an advertised workbench preference to an allowed value.", ["preference", "value"], [], true),
  pin_workspace: control("设置工作区置顶", "Pin workspace", "Pin or unpin this workspace.", ["enabled"], [], false, true),
  set_skill: control("切换技能状态", "Enable or disable skill", "Set the enabled state of an installed MAIN skill.", ["skill_id", "enabled"], [], true),
  refresh_skills: control("刷新技能列表", "Refresh skills", "Discover skills from enabled sources for this workspace.", []),
  connect_mcp: control("连接 MCP", "Connect MCP", "Connect a configured MCP server and check discovery.", ["server"], [], true),
  disconnect_mcp: control("断开 MCP", "Disconnect MCP", "Disable a configured MCP server and withdraw its tools.", ["server"], [], true),
  refresh_mcp: control("刷新 MCP 工具", "Refresh MCP tools", "Rediscover tools on enabled MCP servers and inspect connection results.", [], [], true),
  open_canvas: control("打开画布", "Open Canvas", "Switch the desktop to its Canvas surface.", []),
  open_file: control("打开文件预览", "Open file", "Show a workspace file in the desktop preview.", ["path"], ["line"], false, true),
  show_panel: control("打开面板", "Show panel", "Open a workbench panel or return to the main chat.", ["panel"]),
} as const;
export type MainControl = keyof typeof MAIN_CONTROL_CATALOG;
export const MAIN_CONTROLS = Object.keys(MAIN_CONTROL_CATALOG) as MainControl[];
export const MAIN_CONTROL_TOOLS = new Map(MAIN_CONTROLS.map(key => ["main_" + key, key] as const));

export function mainControlValid(args: Readonly<Record<string, unknown>>): args is Record<string, unknown> & { operation: MainControl } {
  const operation = args.operation as MainControl;
  if (!MAIN_CONTROLS.includes(operation)) return false;
  const { fields, required } = MAIN_CONTROL_CATALOG[operation];
  if (required.some(key => args[key] === undefined)) return false;
  if ((args.session_id === undefined) !== (args.session_epoch === undefined)) return false;
  if (operation === "show_panel" && !mainPanels(true).includes(String(args.panel))) return false;
  if (operation === "set_preference") {
    const key = args.preference as keyof typeof MAIN_PREFERENCES;
    if (!Object.prototype.hasOwnProperty.call(MAIN_PREFERENCES, key) ||
        !(MAIN_PREFERENCES[key] as readonly unknown[]).includes(args.value)) return false;
  }
  return Object.entries(args).every(([key, value]) => {
    if (key === "operation" || value === undefined) return true;
    if (key !== "request_index" && !fields.includes(key)) return false;
    if (key === "request_index" || key === "storage_revision") return Number.isSafeInteger(value) && Number(value) >= 0;
    if (key === "session_id" || key === "line") return Number.isSafeInteger(value) && Number(value) > 0;
    if (key === "enabled" || key === "activate") return typeof value === "boolean";
    return (key === "value" && typeof value === "boolean") || (typeof value === "string" && !!value.trim());
  });
}
export const MANAGED_SESSION_OPERATIONS = [
  "create_workspace_session", "send_workspace_session_message", "cancel_workspace_session",
] as const;
export type MainOperation = MainControl | "create_skill" | typeof MANAGED_SESSION_OPERATIONS[number];
export const MAIN_OPERATIONS: readonly MainOperation[] = [...MANAGED_SESSION_OPERATIONS, ...MAIN_CONTROLS, "create_skill"];

// Both public creation tools start with the same user goal. The handoff
// distinguishes an empty conversation from a managed worker.
export const MAIN_OPERATION_INTENTS = MAIN_OPERATIONS.filter(id => id !== "create_workspace_session");

export interface MainOperationGoal {
  readonly operation: MainOperation;
  /** Exact span of the current user input. Multiple spans can share a verb. */
  readonly excerpt: string;
  readonly sessionId?: number;
  readonly mode?: "analyze" | "execute";
  readonly waitForResult?: true;
  /** The assigned worker needs the original request as context. Its
   * system role limits execution to the delegated part. */
  readonly useRequestContext?: true;
  readonly activate?: boolean;
}
export interface MainOperationReceipt {
  readonly operation: MainOperation;
  readonly sessionId?: number;
  readonly sessionEpoch?: string;
  readonly turnId?: string;
  readonly runId?: string;
  readonly attemptId?: string;
  readonly mode?: "analyze" | "execute";
  readonly durable?: boolean;
  readonly selected?: boolean;
  readonly title?: string;
  readonly createdSessionId?: number;
  readonly panel?: typeof MAIN_PANELS[number] | "canvas";
  readonly futureTurns?: true;
  readonly requestIndex?: number;
}

export function mainOperationTool(operation: MainOperation) {
  return (MAIN_CONTROLS as readonly string[]).includes(operation) ? "main_" + operation : operation;
}

export function parseMainOperations(raw: unknown, request: string): MainOperationGoal[] | null {
  if (!Array.isArray(raw)) return null;
  const goals: MainOperationGoal[] = [];
  for (const value of raw) {
    const requested = MAIN_CONTROL_TOOLS.get(value?.operation) ?? value?.operation;
    if (!value || typeof value !== "object" || !MAIN_OPERATIONS.includes(requested)) return null;
    const span = value.source === "currentRequest" && value.excerpt == null ? request : value.excerpt;
    if (typeof span !== "string" || !span.trim() || !request.includes(span.trim())) return null;
    const creation = value.operation === "new_session";
    const { sessionId, waitForResult } = value;
    // null explicitly requests a conversation with no initial task. A mode
    // is never by itself authority to run the parent instruction in a child.
    const blank = creation && (value.mode === "empty" || (value.mode == null && value.task === null));
    if (creation && !blank && value.mode !== "analyze" && value.mode !== "execute") return null;
    if (blank && (waitForResult === true || value.task != null)) return null;
    const worker = creation && !blank;
    const operation = worker ? "create_workspace_session" : requested;
    const launches = operation === "create_workspace_session" || operation === "send_workspace_session_message";
    // The fixed decision schema carries a mode for every action. Only a
    // launch can consume it; incidental fields must not grant a child run.
    const mode = launches ? value.mode : undefined;
    const activate = worker ? undefined : value.activate;
    const spec = MAIN_CONTROL_CATALOG[operation as MainControl];
    if (sessionId != null && (operation === "create_skill" || (spec && !spec.fields.includes("session_id")))) return null;
    if (sessionId != null && (!Number.isSafeInteger(sessionId) || sessionId <= 0 ||
        !request.split(/\D+/u).includes(String(sessionId)) || operation === "create_workspace_session" || operation === "new_session")) return null;
    if (mode != null && mode !== "execute" && mode !== "analyze") return null;
    if (activate != null && (typeof activate !== "boolean" || !spec?.fields.includes("activate"))) return null;
    const useRequestContext = (worker || (launches && value.source === "currentRequest" && !value.excerpt)) &&
      value.task === undefined;
    // Multiple workers must each have a distinct, grounded assignment;
    // never broadcast the whole request to unrelated destinations.
    if (useRequestContext && raw.length !== 1) return null;
    const task = useRequestContext ? request : launches && value.task != null ? value.task : span;
    if (launches && (!mode || (!worker && typeof waitForResult !== "boolean") || typeof task !== "string" ||
        !task.trim() || !request.includes(task.trim()) || (!useRequestContext && task.trim() === request.trim()))) return null;
    if (waitForResult != null && typeof waitForResult !== "boolean") return null;
    // With no explicit launch-only handoff, admission alone cannot fulfil
    // the request. Keep the exact child outcome as a completion requirement.
    goals.push({ operation, excerpt: task.trim(), ...(sessionId ? { sessionId } : {}),
      ...(useRequestContext && { useRequestContext: true as const }),
      ...(launches && mode ? { mode } : {}), ...(launches && waitForResult !== false ? { waitForResult: true } : {}),
      ...(activate != null ? { activate } : {}) });
  }
  return goals;
}

/** Issued by trusted built-ins only; a model, tool text or connector with a
 * similarly named operation cannot manufacture an admission. */
export function mainOperationReceipt(name: string, args: Readonly<Record<string, unknown>>,
    raw: unknown): MainOperationReceipt | undefined {
  if (!raw || typeof raw !== "object") return;
  const r = raw as Record<string, unknown>;
  if (r.ok !== true) return;
  const requestIndex = Number.isSafeInteger(args.request_index) ? Number(args.request_index) : undefined;
  const sessionId = Number(r.sessionId);
  const hasSession = Number.isSafeInteger(sessionId) && sessionId > 0;
  if (name === "create_skill" && r.name && r.scope && (r.active === true ||
      (r.scope === "workspace" && r.written === true && r.registered === true))) {
    return { operation: name, requestIndex };
  }
  const control = MAIN_CONTROL_TOOLS.get(name);
  if (control && r.operation === control && r.applied === true) {
    const target = control === "fork_session" ? Number(r.sourceSessionId) : sessionId;
    const targetEpoch = control === "fork_session" ? r.sourceSessionEpoch : r.sessionEpoch;
    if (args.session_id !== undefined && (args.session_id !== target || args.session_epoch !== targetEpoch)) return;
    if (control === "new_session" || control === "fork_session") {
      if (!hasSession || !Number.isSafeInteger(target) || target <= 0 || typeof r.durable !== "boolean" ||
          typeof r.selected !== "boolean" || typeof r.sessionEpoch !== "string" || !r.sessionEpoch) return;
      return { operation: control, sessionId: target, createdSessionId: sessionId, sessionEpoch: r.sessionEpoch,
        title: typeof r.title === "string" ? r.title : undefined, selected: r.selected, durable: r.durable, requestIndex };
    }
    const panel = control === "show_panel" ? args.panel : control === "open_canvas" ? "canvas" : undefined;
    if (panel !== undefined && panel !== r.panel) return;
    if (control === "switch_session" && r.selected !== true) return;
    if (control === "set_preference" && (args.preference !== r.preference || args.value !== r.value)) return;
    if (control === "open_file" && args.path !== r.path) return;
    if (control === "set_model" && args.model_id !== r.modelId) return;
    if (control === "set_skill" && (args.skill_id !== r.skillId || args.enabled !== r.enabled)) return;
    if (control === "pin_workspace" && args.enabled !== r.pinned) return;
    return { operation: control, ...(Number.isSafeInteger(target) && target > 0 ? { sessionId: target } : {}),
      ...(typeof targetEpoch === "string" && { sessionEpoch: targetEpoch }),
      ...(panel !== undefined && { panel: panel as MainOperationReceipt["panel"] }),
      ...(r.appliesTo === "future_turns" && { futureTurns: true as const }), requestIndex };
  }
  if (!hasSession || typeof r.turnId !== "string" || !r.turnId) return;
  if (name === "cancel_workspace_session" && r.alreadyIdle === false &&
      sessionId === args.session_id && r.turnId === args.turn_id &&
      typeof r.sessionEpoch === "string" && r.sessionEpoch === args.session_epoch &&
      typeof r.runId === "string" && r.runId === args.run_id &&
      typeof r.attemptId === "string" && r.attemptId === args.attempt_id) {
    return { operation: name, sessionId, turnId: r.turnId, sessionEpoch: r.sessionEpoch,
      runId: r.runId, attemptId: r.attemptId, requestIndex };
  }
  if (name !== "create_workspace_session" && name !== "send_workspace_session_message") return;
  if (r.created !== (name === "create_workspace_session") || r.phase !== "accepted" ||
      (r.created === false && (sessionId !== args.session_id || r.sessionEpoch !== args.session_epoch)) || typeof r.durable !== "boolean" ||
      !(r.mode === "analyze" || r.mode === "execute") || r.mode !== (args.mode ?? "analyze") ||
      ![r.sessionEpoch, r.runId, r.attemptId].every(v => typeof v === "string" && !!v)) return;
  return { operation: name, sessionId, turnId: r.turnId, sessionEpoch: String(r.sessionEpoch), runId: String(r.runId),
    attemptId: String(r.attemptId), mode: r.mode, durable: r.durable,
    title: typeof r.title === "string" ? r.title : undefined, requestIndex };
}

export function matchesMainGoal(goal: MainOperationGoal, operation: unknown, sessionId: unknown, mode: unknown) {
  return goal.operation === operation && (goal.sessionId == null || sessionId === goal.sessionId) &&
    (!goal.mode || mode === goal.mode);
}

export interface MainSessionRun {
  readonly sessionId: number;
  readonly sessionEpoch: string;
  readonly turnId: string;
  readonly runId: string;
  readonly attemptId: string;
}

export interface MainResultReceipt extends MainSessionRun {
  readonly resultKind: string;
}

export function sameMainSessionRun(run: MainSessionRun, receipt: MainOperationReceipt) {
  return run.sessionId === receipt.sessionId && run.sessionEpoch === receipt.sessionEpoch &&
    run.turnId === receipt.turnId && run.runId === receipt.runId && run.attemptId === receipt.attemptId;
}

export function mainGoalProgress(goals: readonly MainOperationGoal[], receipts: readonly MainOperationReceipt[],
    results: readonly MainResultReceipt[]) {
  const fulfilled = new Map<number, MainOperationReceipt>();
  const consumed = new Set<string>();
  for (const receipt of receipts) {
    const index = receipt.requestIndex ?? goals.findIndex((goal, i) => !fulfilled.has(i) &&
      matchesMainGoal(goal, receipt.operation, receipt.sessionId, receipt.mode));
    const goal = goals[index];
    if (!goal || fulfilled.has(index) || !matchesMainGoal(goal, receipt.operation, receipt.sessionId, receipt.mode)) continue;
    const identity = JSON.stringify([receipt.operation, receipt.createdSessionId ?? receipt.sessionId,
      receipt.createdSessionId || receipt.operation === "create_workspace_session" || receipt.operation === "new_session"
        ? null : receipt.turnId ?? index]);
    if (consumed.has(identity) || (goal.activate !== undefined && receipt.selected !== goal.activate)) continue;
    consumed.add(identity);
    fulfilled.set(index, receipt);
  }
  return goals.map((goal, index) => {
    const receipt = fulfilled.get(index);
    const result = receipt && results.find(r => sameMainSessionRun(r, receipt));
    return { goal, index, receipt, result, confirmed: !!receipt && (!goal.waitForResult || result?.resultKind === "success") };
  });
}

export function mainGoalsSatisfied(goals: readonly MainOperationGoal[], receipts: readonly MainOperationReceipt[],
    results: readonly MainResultReceipt[]): boolean {
  return goals.length > 0 && mainGoalProgress(goals, receipts, results).every(item => item.confirmed);
}

/** Compact confirmation rendered from the host effect. Never interpolate
 * untrusted model arguments, settings values, server output or credentials. */
export function describeMainControl(receipt: MainOperationReceipt, language: "zh" | "en") {
  const spec = MAIN_CONTROL_CATALOG[receipt.operation as MainControl];
  if (!spec) return;
  const en = language === "en";
  const label = spec[language];
  const id = receipt.createdSessionId ?? receipt.sessionId;
  const name = receipt.title?.replace(/[`\r\n]+/gu, " ").trim();
  const target = name && id ? " `" + name + "` (#" + id + ")" : id ? " #" + id : "";
  const result = [label + target];
  if (receipt.panel && receipt.panel !== "canvas" && MAIN_PANELS.includes(receipt.panel)) {
    result[0] += en ? " (" + PANEL_NAMES[receipt.panel][1] + ")" : "（" + PANEL_NAMES[receipt.panel][0] + "）";
  }
  if (receipt.futureTurns) result.push(en ? "applies to future turns" : "从后续回合生效");
  if (receipt.selected) result.push(en ? "opened in the foreground" : "已切换至该会话");
  if (receipt.durable === false) result.push(en ? "temporary, recording is off" : "记录已关闭，仅临时保留");
  return result.join(en ? ", " : "，");
}
