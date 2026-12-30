import { expect, type Page } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import { inspectionBranches } from "../fixtures/inspectionBranches";

// Exercise the real Composer, runtime, model lanes, SQLite checkpoints and native
// tools. Script only the model responses, without issuing spawn or wait calls.
export async function exerciseAutomaticSubagents(page: Page, root: string, model: string,
    { capacity, enabled, immediate = false, inspection = false, writers = false }:
    { capacity: number; enabled: boolean; immediate?: boolean; inspection?: boolean; writers?: boolean }) {
  const files = inspection ? inspectionBranches().files : ["bag.cjs", "volume.cjs", "profile.cjs"];
  const check = "node -e 'const assert = require(\"node:assert/strict\");" +
    'for (const file of ' + JSON.stringify(files) + ') assert.equal(require("./"+file)(42), 42);' + "'";
  const graph = inspection ? inspectionBranches(check) : undefined;
  const prompt = writers
    ? "创建 " + files.join("、") + " 三个独立模块，分别导出原样返回参数的函数，检查每个文件的内容。"
    : "修复 " + files.join("、") + " 保存时丢失参数的问题。用 Node.js 断言验证每个模块。";
  for (const file of writers ? [] : graph?.batches.flat() ?? files) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), "module.exports = value => null;\n");
  }
  (page as any).__workbenchCommandCheck = async (cmd: string, args: any) => {
    if (cmd === "run_command") expect(args.command).toBe(check);
    if (cmd === "run_isolated_test") throw Error("Only the fixture verifier is permitted");
  };
  await page.goto("/?e2eScenario=real-omlx-plan-flow&workspaceConversation=1&model=" + encodeURIComponent(model));
  const composer = page.getByTestId("composer-textarea");
  await expect(composer).toBeVisible();
  const slots = enabled ? Math.min(capacity - 1, files.length - 1) : 0;
  await page.evaluate(async ({ files, check, prompt, capacity, slots, immediate, graph, writers }) => {
    const host = window as any;
    const url = performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(url);
    const state = useAppStore.getState;
    const config = state().config;
    useAppStore.setState({ config: { ...config, local: { ...config.local, maxActiveRequests: capacity } } });
    const requests: {lane: string; action: string; target?: string; tools: string[]}[] = [];
    const streams = new Map<string, string[]>();
    const reads = new Set<string>();
    const edits = new Set<string>();
    const children = new Set<string>();
    const seenAdvice = new Set<string>();
    let parentStarted = false;
    let release!: () => void;
    const overlap = new Promise<void>(resolve => { release = resolve; });
    const batches = graph?.batches.slice() ?? [];
    const tasks = graph?.tasks ?? files.map((file, i) => ({ id: "save" + i, title: "修复 " + file + " 参数保存",
      kind: "change", targets: [file], status: i ? "pending" : "in_progress" }));
    host.__automaticStatus = () => {
      const s = state();
      const turn = s.conversationTurns.at(-1);
      const ledger = s.runtimeV2Checkpoints[turn?.id]?.events ?? [];
      return {
        requests, seenAdvice: [...seenAdvice], outcome: turn?.runtimeOutcome?.resultKind, waiting: s.activeActionRequest?.kind,
        legacy: !!turn?.collaboration, running: s.isGenerating,
        events: ledger.filter((e: any) => ["command.scheduled", "subagent.completed", "subagent.handoff_delivered",
          "run.completed", "turn.completed", "validation.completed", "tool.completed", "command.failed"].includes(e.type))
          .map((e: any) => ({ type: e.type, seq: e.sequence, job: e.jobId, status: e.status, reason: e.failureReasonCode,
            command: e.command?.kind, tool: e.command?.payload.toolName, scope: e.command?.payload.arguments?.required_paths,
            scheduled: !!e.command?.payload.automaticTaskKey, evidence: e.evidenceIds?.length,
            path: e.command?.payload.arguments?.path, replay: e.receiptOrigin === "replayed",
            access: e.command?.payload.arguments?.access_mode,
            phase: e.command?.phase, skip: e.command?.payload.proactiveSkipReason, slots: e.command?.payload.remainingSubagentCapacity,
            message: e.status && e.status !== "succeeded" ? e.modelContent?.slice(0,150) : undefined })),
      };
    };
    host.__MAIN_E2E_CHAT_STREAM_OPEN = async (args: any) => {
      const body = JSON.parse(args.body);
      const tools = (body.tools ?? []).map((t: any) => t.function.name);
      const instructions = body.messages.filter((m: any) => m.role === "system")
        .map((m: any) => String(m.content)).join("\n");
      const child = instructions.match(/^Allowed paths: (.+)$/m)?.[1]?.trim();
      const preflight = !tools.length && instructions.includes("Interpret MAIN");
      const lane = preflight ? "intake" : child || "parent";
      if (graph && lane === "parent") {
        const messages = body.messages.map((message: any) => String(message.content)).join("\n");
        for (const file of files) {
          if (messages.includes(file + " 返回空值，应保留参数 [parent:")) seenAdvice.add(file);
        }
      }
      if (requests.length > (graph ? 30 + files.length : 30)) throw Error("Unexpected model loop");
      type Action = { name: string; arguments: Record<string, unknown> };
      let call: Action | undefined;
      let companions: Action[] = [];
      let content = "";
      if (preflight) {
        content = JSON.stringify({ semantic: { objective: prompt, workType: "implement", answerFormat: "report",
          requiredCapabilities: ["workspace_read","workspace_write","command"], forbiddenCapabilities: [], approvalRequiredCapabilities: [] } });
      } else if (writers) {
        const moduleBody = "module.exports = value => value;\n";
        const write = (path: string) => ({name: "write_file", arguments: {path, content: moduleBody}});
        if (child) {
          if (!files.slice(1).includes(child) || !instructions.includes("Access mode: write")) throw Error("Invalid writer");
          if (!children.has(child)) {
            children.add(child);
            call = write(child);
          } else {
            const staged = body.messages.find((m: any) => m.role === "tool" && m.content.includes("CHILD_MUTATION_STAGED"));
            const evidence = staged?.content.match(/evidenceId: (\S+)/)?.[1];
            if (!evidence) throw Error("Missing staged mutation for " + child);
            content = "已暂存 " + child + " [" + evidence + "]。";
          }
        } else if (!requests.some(r => r.lane === "parent")) {
          call = { name: "record_execution_contract", arguments: {
            summary: prompt, root_causes: ["模块尚未创建"],
            changes: files.map(path => ({ operation: "create", targets: [path], change: "创建 " + path,
              expected_outcome: "导出原样返回参数的函数" })),
            validations: [{kind: "assertion", expected_outcome: "各模块均保留输入",
              file_assertions: files.map(path => ({path, operator: "contains", text: "value => value"}))}],
          }};
        } else if (!parentStarted) {
          parentStarted = true;
          call = write(files[0]);
        } else content = "已创建三个独立模块并核对内容。";
      } else if (child && graph) {
        if (children.has(child)) throw Error("Duplicate child request: " + child);
        children.add(child);
        const system = body.messages.find((m: any) => String(m.content).includes("PARENT_CONTEXT_CAPSULE:"));
        const capsule = JSON.parse(system.content.split("PARENT_CONTEXT_CAPSULE:\n")[1]);
        content = child.split(", ").map((file: string) => {
          const source = capsule.parentEvidenceCatalog.find((entry: any) => entry.target === file && entry.kind === "source");
          const visible = capsule.relevantParentContext.some((entry: any) =>
            entry.target === file && entry.version === source?.version && entry.content.includes("value => null"));
          if (!source || !visible || !files.includes(file)) throw Error("Missing inherited source: " + file);
          return file + " 返回空值，应保留参数 [" + source.id + "]。";
        }).join("\n");
      } else if (child) {
        if (!files.includes(child)) throw Error("Unrecognized child scope: " + child);
        if (!children.has(child)) {
          children.add(child);
          call = { name: "read_file", arguments: { path: child } };
        } else {
          const evidenceId = JSON.stringify(body.messages).match(/CHILD_EVIDENCE_ID: (\S+?)\\n/)?.[1];
          if (!evidenceId) throw Error("Missing child read receipt: " + child);
          content = child + " 返回空值，应保留传入的保存参数。" + evidenceId;
        }
      } else if (!requests.some(r => r.lane === "parent")) {
        call = { name: "update_tasks", arguments: { tasks } };
      } else if (batches.length) {
        const batch = batches.shift()!;
        const actions = batch.map(path => {
          reads.add(path);
          return { name: "read_file", arguments: { path } };
        });
        [call, ...companions] = actions;
        if (graph && batch.includes(graph.panel)) parentStarted = true;
      } else if (edits.size < files.length) {
        const file = files[edits.size]!;
        if (!reads.has(file)) {
          reads.add(file);
          parentStarted = true;
          call = { name: "read_file", arguments: { path: file } };
        } else {
          edits.add(file);
          call = { name: "replace_in_file", arguments: { path: file, search_text: "value => null", replace_text: "value => value" } };
        }
      } else if (!requests.some(r => r.action === "run_command")) {
        call = { name: "run_command", arguments: { command: check, description: "Verify persisted values" } };
      } else if (!graph && requests.filter(r => r.action === "update_tasks").length === 1) {
        call = { name: "update_tasks", arguments: { tasks: tasks.map(t => ({ ...t, status: "completed" })) } };
      } else content = "已修复各模块的保存问题，Node.js 断言验证通过。";
      requests.push({ lane, action: call?.name ?? "answer", target: call?.arguments.path as string | undefined, tools });
      const frame = (delta: unknown, finish_reason: string | null) =>
        "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
      const delta = call ? { tool_calls: [call, ...companions].map((item, index) => ({
        index, id: "wire-" + requests.length + "-" + index, type: "function",
        function: { name: item.name, arguments: JSON.stringify(item.arguments) },
      })) } : { content };
      streams.set(args.streamId, [frame(delta, null), frame({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n"]);
      // Hold the first independent actions until all expected lanes are occupied.
      // This exposes a premature parent wait or single-job bottleneck deterministically.
      if (parentStarted && children.size >= slots) release();
      const hold = graph ? child || parentStarted : call?.name === (writers ? "write_file" : "read_file");
      if (hold && !immediate) await overlap;
      return { status: 200 };
    };
    host.__MAIN_E2E_CHAT_STREAM_READ = async (id: string) => {
      const chunk = streams.get(id)?.shift() ?? "";
      if (!chunk) streams.delete(id);
      return { chunk, done: !chunk };
    };
  }, { files, check, prompt, capacity, slots, immediate, graph, writers });
  const toggle = page.getByTestId("composer-subagent-preference-toggle");
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-pressed") === "true") !== enabled) await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", String(enabled));
  await composer.fill(prompt);
  await page.getByTestId("composer-send-button").click();
  const snapshot = () => page.evaluate(() => (window as any).__automaticStatus());
  try {
    await expect.poll(async () => {
      const s = await snapshot();
      if (s.waiting === "tool_permission") await page.getByTestId("execution-capsule-tool-approve-once").click({ timeout: 1500 });
      // The visible outcome may arrive one projection before the durable terminal.
      return !s.running && !s.waiting && s.events.some((e: any) => e.type === "turn.completed") ? s.outcome : undefined;
    }, { timeout: graph ? 50_000 : 30_000 }).toBe("success");
    const { events, requests, legacy, seenAdvice } = await snapshot();
    expect(legacy).toBe(false);
    const parent = requests.filter((r: any) => r.lane === "parent");
    expect(parent[0].action).toBe(writers ? "record_execution_contract" : "update_tasks");
    expect(parent[1]).toMatchObject({ action: writers ? "write_file" : "read_file", target: graph?.type ?? files[0] });
    const tools = parent.flatMap((r: any) => r.tools);
    expect(tools).not.toContain("coordinate_sessions");
    expect(parent[0].tools.includes("spawn_subagent")).toBe(slots > 0);
    expect(requests.filter((r: any) => /^(spawn_subagent|wait_subagents)$/.test(r.action))).toHaveLength(0);
    const calls = events.filter((e: any) => e.command === "request_model");
    const jobs = events.filter((e: any) => e.command === "schedule_subagents");
    expect(jobs.every((e: any) => e.scheduled && e.access === (writers ? "write" : "read"))).toBe(true);
    if (graph) {
      const reads = events.filter((e: any) => e.tool === "read_file");
      expect(reads.map((e: any) => e.path)).toEqual(graph.batches.flat());
      expect(events.some((e: any) => e.replay)).toBe(false);
      expect(events.filter((e: any) => e.tool === "update_tasks")).toHaveLength(1);
      const afterBatch = reads.find((e: any) => e.path === graph.batches[2].at(-1)).seq;
      const nextRead = reads.find((e: any) => e.path === graph.panel).seq;
      expect(jobs.filter((e: any) => e.seq > afterBatch && e.seq < nextRead).map((e: any) => e.scope))
        .toEqual([graph.sentence, graph.type]);
      const typeEdit = events.find((e: any) => e.tool === "replace_in_file" && e.path === graph.type);
      expect(jobs).toHaveLength(3);
      expect(jobs[2].seq).toBeGreaterThan(typeEdit.seq);
      expect(jobs[2].phase).toBe("validating");
      expect(jobs[2].scope.split("\n").sort()).toEqual(graph.files.slice(-3).sort());
      expect(jobs.every((e: any) => !e.scope.includes(graph.shared))).toBe(true);
      expect(seenAdvice.sort()).toEqual(jobs.flatMap((e: any) => e.scope.split("\n")).sort());
      expect(events.filter((e: any) => e.type === "validation.completed")).toHaveLength(1);
    } else {
      expect(jobs.filter((e: any) => e.seq < calls[1].seq)).toHaveLength(slots);
      expect(jobs.map((e: any) => e.scope).sort()).toEqual(slots ? files.slice(1).sort() : []);
    }
    const reports = events.filter((e: any) => e.type === "subagent.completed");
    expect(reports).toHaveLength(jobs.length);
    expect(reports.every((e: any) => e.status === "completed")).toBe(true);
    const children = requests.filter((r: any) => !["parent", "intake"].includes(r.lane));
    expect(children.filter((r: any) => r.action === "read_file")).toHaveLength(graph || writers ? 0 : jobs.length);
    if (writers) {
      expect(parent.filter((r: any) => r.action === "write_file")).toHaveLength(1);
      expect(children.filter((r: any) => r.action === "write_file").map((r: any) => r.target).sort())
        .toEqual(files.slice(1).sort());
      expect(events.filter((e: any) => e.type === "validation.completed")).toHaveLength(1);
    }
    const delivered = events.filter((e: any) => e.type === "subagent.handoff_delivered");
    expect(delivered.every((e: any) => graph ? e.evidence === 0 : e.evidence > 0)).toBe(true);
    expect(delivered.map((e: any) => e.job).sort()).toEqual(reports.map((e: any) => e.job).sort());
    expect(events.filter((e: any) => e.type === "run.completed")).toHaveLength(1);
    expect(events.filter((e: any) => e.type === "turn.completed")).toHaveLength(1);
    const finalization = events.filter((e: any) => e.command === "finalize_turn");
    expect(finalization).toHaveLength(1);
    expect(delivered.every((e: any) => e.seq < finalization[0].seq)).toBe(true);
    expect(parent.filter((r: any) => r.action === "answer").length).toBeLessThanOrEqual(1);
    for (const file of files) expect(await fs.readFile(path.join(root, file), "utf8")).toContain("value => value");
  } catch (error) {
    const s = await snapshot();
    const trace = await page.evaluate(() => (window as any).__REAL_OMLX_DEBUG_LOGS__?.filter((x: any) =>
      x.source.includes("subagent") || x.source.includes("model_lane_admission")).slice(-24).map((x: any) => x.source + " " + x.message));
    console.log(JSON.stringify({ ...s, trace, requests: s.requests.map(({ tools, ...r }: any) => r) }));
    throw error;
  }
}
