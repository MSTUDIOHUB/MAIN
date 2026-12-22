import { expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { readBenchmarkWorkspaceFingerprint, summarizeMainBenchmark } from "../../scripts/coding-agent-benchmark.mjs";
import { collaborationSummary, comparisonOracleHash, comparisonScopeOk, coveredMs, measuredUsage } from "../../scripts/runtime-comparison.mjs";
import { verifyCsvDirectEditRepairFixture } from "./realOmlxDirectEditFixture";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export function verifyComparisonTarget(url: string, endpoint: string, body: unknown, model: string) {
  const target = new URL(url);
  if (!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(endpoint) || target.origin !== new URL(endpoint).origin ||
      !["/v1/models", "/v1/chat/completions"].includes(target.pathname) ||
      (target.pathname !== "/v1/models" && JSON.parse(String(body)).model !== model)) {
    throw Error("Runtime comparison only accepts the selected local oMLX model");
  }
}

export type Span = { cmd: string; at: number; ms: number };

export async function runComparison(page: Page, model: string, endpoint: string, apiKey: string, timeoutMs: number) {
  const workspace = (page as any).__realOmlxWorkspace as string;
  const dir = path.dirname(workspace);
  const manifest = JSON.parse(await readFile(path.join(dir, "comparison.json"), "utf8"));
  const initial = await readBenchmarkWorkspaceFingerprint(workspace);
  expect(manifest.fixtureHash).toBe(initial.sha256);
  expect(manifest.oracleHash).toBe(await comparisonOracleHash());
  expect(manifest.model).toBe(model);
  expect(path.basename(workspace)).toBe("workspace");
  expect(process.env.REAL_OMLX_SESSION_STORE_PATH).toBe(path.join(dir, "session.db"));
  const counters = async () => {
    const r = await fetch(new URL("/api/status", endpoint), { redirect: "error",
      headers: { Authorization: "Bearer " + apiKey }, signal: AbortSignal.timeout(5000) });
    return r.ok ? await r.json() : null;
  };
  verifyComparisonTarget(endpoint + "/models", endpoint, null, model);
  await page.goto("/?e2eScenario=real-omlx-plan-flow&workspaceConversation=1&model=" + encodeURIComponent(model));
  await expect.poll(() => page.evaluate(() => !!(window as any).__CODELY_E2E__?.readOnlySnapshot)).toBe(true);
  const preferSubagents = process.env.REAL_OMLX_PREFER_SUBAGENTS === "1";
  const buildRevision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const profile = await page.evaluate(async preferred => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const host = window as any;
    host.__CODELY_E2E__.setPreferSubagents(preferred);
    useAppStore.setState({ autoApproveToolScopes: ["workspace_write", "shell"] });
    const state = useAppStore.getState();
    const config = state.config.local;
    host.__REAL_OMLX_BENCHMARK_EVENTS__ = [];
    return { model: config.model, endpoint: config.endpoint, provider: config.provider, profile: state.config.activeProfile,
      context: config.contextLimit, protocol: config.toolProtocol, scopes: state.autoApproveToolScopes,
      session: state.config.sessionRecordingEnabled, subagents: state.preferSubagents };
  }, preferSubagents);
  expect(profile).toMatchObject({ model, endpoint, provider: "OMLX", profile: "local", session: true, subagents: preferSubagents });
  const before = await counters();
  expect([before?.active_requests, before?.waiting_requests]).toEqual([0, 0]);
  await page.getByTestId("composer-textarea").fill(manifest.prompt);
  const submittedAt = Date.now();
  await page.getByTestId("composer-send-button").click();
  let timedOut = false;
  try {
    await expect.poll(() => page.evaluate(() => {
      const host = (window as any).__CODELY_E2E__;
      const state = host.readOnlySnapshot();
      if (state.isGenerating) return false;
      const snap = host.getSnapshot();
      return !!state.aggregate?.terminalOutcome || !!snap.activeActionRequest || !!host.dispatchError ||
        ["error", "canceled", "failed"].includes(snap.currentTurnStatus);
    }), { timeout: timeoutMs, intervals: [200, 350, 500] }).toBe(true);
  } catch (error) {
    if (Date.now() - submittedAt < timeoutMs - 1000) throw error;
    timedOut = true;
  }
  const elapsedMs = Date.now() - submittedAt;
  const after = await counters().catch(() => null);
  const last = await page.evaluate(() => {
    const host = (window as any).__CODELY_E2E__;
    const { aggregate, finals, debug } = host.readOnlySnapshot();
    const snap = host.getSnapshot();
    return { aggregate, finals, debug, turnStatus: snap.currentTurnStatus, pending: snap.activeActionRequest?.kind, dispatchError: host.dispatchError,
      events: (window as any).__REAL_OMLX_BENCHMARK_EVENTS__ };
  });
  // Leave raw evidence under the opt-in isolated test directory only.
  await writeFile(path.join(dir, "last.json"), JSON.stringify(last), { flag: "wx", mode: 0o600 });
  const final = await readBenchmarkWorkspaceFingerprint(workspace);
  const changed = [...new Set([...Object.keys(initial.files), ...Object.keys(final.files)])]
    .filter(key => initial.files[key] !== final.files[key]);
  const wire = (page as any).__realOmlxProviderWire;
  const spans = ((page as any).__comparisonSpans as Span[]).filter(row => row.at >= submittedAt);
  const runs = summarizeMainBenchmark(last.events, { submittedAt });
  const requestSpans = wire.map((row: any) => ({ at: Date.parse(row.at), ms: row.durationMs }));
  const csv = manifest.task === "csv" ? await verifyCsvDirectEditRepairFixture(workspace) : null;
  const writes = [...((page as any).__comparisonWrites as Set<string>)];
  const report = { task: manifest.task, sample: manifest.sample, fixtureHash: initial.sha256,
    promptHash: hash(manifest.prompt), oracleHash: manifest.oracleHash, profileHash: hash(JSON.stringify(profile)),
    model, endpoint, timeoutMs, cacheMode: "warm-uncontrolled", started: true, timeout: timedOut,
    preferSubagents, buildRevision, fixedProfileHash: hash(JSON.stringify({ ...profile, subagents: undefined })),
    collaboration: collaborationSummary(last.aggregate, wire, requestSpans),
    terminal: last.aggregate?.terminalOutcome?.resultKind ?? last.turnStatus ?? null, visibleFinals: last.finals.length,
    pending: last.pending ?? null, changed, finalHash: final.sha256, approvalRequests: last.events.filter((e: any) =>
      e.event === "store.runtime_v2_tool_permission_requested").length, humanCorrections: 0,
    requiredSubagent: manifest.requiredSubagent, writes,
    scopeOk: comparisonScopeOk(manifest.allowed, changed, writes),
    acceptance: csv?.passed ?? null, elapsedMs, runs,
    providerRequests: wire.length, providerMs: coveredMs(requestSpans), usage: measuredUsage(wire, before, after),
    nativeMs: coveredMs(spans.filter(row => row.cmd !== "save_project_session")),
    saveMs: coveredMs(spans.filter(row => row.cmd === "save_project_session")), saveCount: spans.filter(row => row.cmd === "save_project_session").length,
  };
  await writeFile(path.join(dir, "measurement.json"), JSON.stringify(report, null, 2), { flag: "wx", mode: 0o600 });
  await writeFile(path.join(dir, "spans.json"), JSON.stringify({ spans, requestSpans, profile,
    wire: wire.map(({ at, durationMs, model, maxTokens, usage, tools }: any) =>
      ({ at, durationMs, model, maxTokens, usage, tools })) }), { flag: "wx", mode: 0o600 });
  expect(wire.length).toBeGreaterThan(0);
  expect(wire.every((row: any) => row.model === model && row.responseOrigin === "real_omlx")).toBe(true);
}
