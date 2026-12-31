import { isolatedTestOutcomeLabel, isolatedTestResultLabel, isolatedTestStatus, type IsolatedTestReceipt, type IsolatedTestRequest } from "../isolatedTest";
import { looksLongRunningShellCommand } from "../toolExecutionContract";
import { normalizeValidationWorkspaceCwd } from "../validationContract";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import { comparableMutationVersion, runtimeV2WorkspaceChangeReceipts } from "./validationReceipt";
import { resolveIsolatedFixture } from "./isolatedTestFixture";
import { isIsolatedTestAttempt } from "./validationAttempt";
import { runtimeV2ObservedWorkspaceVersions } from "./toolReceipt";

type Ledger = Pick<TurnAggregateV1, "events" | "turn">;

/** Pin copies to the latest concrete bytes already observed or committed in
 * this turn. Digests of outlines, searches and replayed text are not files. */
function knownVersions(state: Ledger) {
  const versions = new Map<string, string>();
  const writes = new Set(runtimeV2WorkspaceChangeReceipts(state));
  function record(path: string, version: string | null) {
    const key = normalizeValidationWorkspaceCwd(path, state.turn.workspaceKey);
    if (key && version) versions.set(key, comparableMutationVersion(version) || "");
  }
  for (const event of state.events) {
    if (event.type === "tool.completed") {
      if (event.receiptOrigin === "replayed") continue;
      if (event.status === "succeeded" && event.presentation?.toolName === "read_file") {
        for (const item of event.evidence) if (item.kind === "source") record(item.target, item.version);
      }
      for (const item of runtimeV2ObservedWorkspaceVersions(event)) record(item.target, item.version);
    }
    if ((event.type === "tool.completed" || event.type === "subagent.completed") && writes.has(event)) {
      for (const item of event.evidence) if (item.kind === "mutation") record(item.target, item.version);
    }
  }
  return versions;
}

export function bindIsolatedTestRequest(state: TurnAggregateV1 | null, args: Record<string, unknown>): IsolatedTestRequest {
  const { command, description } = args;
  if (!state || typeof command !== "string" || !command.trim() || looksLongRunningShellCommand(command) ||
      typeof description !== "string" || !description.trim() ||
      Object.keys(args).some(key => !["command", "description", "sources", "files", "timeout_ms", "expected_stdout", "retry_from", "edits"].includes(key))) {
    throw new Error("Specify a finite command and purpose. MAIN manages the working directory.");
  }
  const { sources, ...fixture } = resolveIsolatedFixture(state, args);
  const versions = knownVersions(state);
  return {
    ...fixture, command: command.trim(), description,
    sources: sources.map(path => {
      const key = normalizeValidationWorkspaceCwd(path, state.turn.workspaceKey);
      const version = typeof path === "string" && key && versions.get(key);
      if (!version || !/^sha256-[a-f0-9]{64}$/.test(version)) {
        throw new Error(`Read the exact workspace-relative source before copying it: ${JSON.stringify(path)}`);
      }
      return { path, version };
    }),
  };
}

export type LocalCheck = IsolatedTestReceipt & { current: boolean };

function currentInputs(test: IsolatedTestReceipt, versions: Map<string, string>, workspace: string) {
  return test.sourcesCurrent && test.sources.every(source =>
    versions.get(normalizeValidationWorkspaceCwd(source.path, workspace) || "") === source.version);
}

export function isolatedTestHistory(state: Ledger): LocalCheck[] {
  const tests = state.events.flatMap(event => isIsolatedTestAttempt(event) ? [event.isolatedTest] : []);
  if (!tests.length) return [];
  const versions = knownVersions(state);
  return tests.map(test => ({ ...test, current: currentInputs(test, versions, state.turn.workspaceKey) }));
}

/** A compact reminder survives transcript compaction. It describes the
 * copied inputs, never infers which code the harness actually exercised. */
export function isolatedTestReminder(state: TurnAggregateV1): string {
  const run = state.run?.identity;
  if (!run) return "";
  const last = [...state.events].reverse().find(event =>
    isIsolatedTestAttempt(event) && isSameCanonicalRunIdentity(event.run, run));
  if (!last || !isIsolatedTestAttempt(last)) return "";
  const test = last.isolatedTest;
  const current = currentInputs(test, knownVersions(state), state.turn.workspaceKey);
  return [
    JSON.stringify({ local_check: test.outcome, test_id: test.fixtureId, current,
      copied: test.sources.map(item => item.path), cleanup_verified: test.cleanup.verified }),
    "These are the workspace files MAIN staged. Distinguish simulations from project tests. MAIN handles cleanup outside the workspace.",
    test.outcome === "exited_zero" || test.outcome === "output_matched"
      ? "Reuse applicable results. Repeat only for a changed input or a specific gap."
      : "Check the failure against the requested behavior before changing expectations." +
        (test.fixtureId ? " To fix the harness, use retry_from and edits." : ""),
  ].join(" ");
}

export function isolatedTestLines(tests: readonly LocalCheck[], language: "zh" | "en"): string[] {
  const zh = language === "zh";
  // Group by exact copied versions. Two harnesses on the same files need
  // not check the same behavior, so keep all outcome counts and warnings.
  const groups = new Map<string, LocalCheck[]>();
  for (const test of tests) {
    const key = JSON.stringify([test.current, test.sources.map(item => [item.path, item.version]).sort()]);
    const group = groups.get(key);
    if (group) group.push(test);
    else groups.set(key, [test]);
  }
  return Array.from(groups.values(), group => {
    const last = group[group.length - 1]!;
    const scope = last.sources.map(item => "`" + item.path.replace(/`/g, "") + "`").join(zh ? "、" : ", ");
    let status = isolatedTestStatus(last, language);
    if (group.length > 1) {
      const counts = new Map<LocalCheck["outcome"], number>();
      for (const test of group) counts.set(test.outcome, (counts.get(test.outcome) ?? 0) + 1);
      const outcomes = [...counts].map(([outcome, n]) => {
        const label = outcome === "exited_zero" ? (zh ? "仅正常退出" : "exited without verified assertions")
          : isolatedTestOutcomeLabel(outcome, language);
        return zh ? `${label} ${n} 次` : `${n} × ${label}`;
      }).join(zh ? "，" : ", ");
      const unconfirmed = group.filter(test => !test.cleanup.verified).length;
      const verified = group.length - unconfirmed;
      const latest = isolatedTestResultLabel(last, language);
      status = [
        zh ? `共 ${group.length} 次（${outcomes}）` : `${group.length} attempts (${outcomes})`,
        zh ? `最近一次${latest}` : `latest attempt — ${latest}`,
        verified ? (zh ? `${verified} 次临时目录已清理` : `${verified} directories removed`) : "",
        unconfirmed ? (zh ? `${unconfirmed} 次清理未确认，可能有残留` : `cleanup unconfirmed for ${unconfirmed}, files may remain`) : "",
      ].filter(Boolean).join(zh ? "，" : ", ");
    }
    return zh
      ? `- 局部测试（${scope || "仅临时文件"}${last.current ? "" : "，版本已失效"}）${status}。`
      : `- Local check (${scope || "temporary files only"}${last.current ? "" : ", stale version"}) — ${status}.`;
  });
}
