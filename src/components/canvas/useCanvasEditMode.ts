import { useEffect, useRef, useState } from "react";
import type { StructureDomain } from "../../lib/canvasStructure";
import { editModeCommand, godotTestCommand, jsTestCommand, type EditModeReport } from "../../lib/canvasStructureReview";
import { runUnityEditorOperation, shellPermissionPreflight } from "../../lib/ipc";

export function editModeError(error: string, zh: boolean) {
  if (/ABORT|CANCEL/i.test(error)) return zh ? "已取消本次测试。" : "Test run canceled.";
  if (/DENIED|APPROVAL/i.test(error)) return zh ? "工作区权限未允许这次测试。" : "The workspace did not allow this test run.";
  if (/LOCKED|BUSY/.test(error)) return zh ? "项目正忙或已打开。请关闭该项目的编辑器后再试。" : "Project busy or open. Close its Editor before retrying.";
  if (/TIMEOUT/.test(error)) return zh ? "测试运行超时，未确认结果。" : "Test run timed out. No confirmed result.";
  if (/CHANGED|INVALID/.test(error)) return zh ? "源码、测试范围或项目版本已变化。请重新扫描。" : "Source, tests or project version changed. Rescan before running.";
  if (/COMPILE_FAILED/.test(error)) return zh ? "项目编译失败，未取得测试结果。" : "Compilation failed. No test result.";
  if (/JS_TEST_RUNNER_REQUIRED/.test(error)) return zh ? "未检测到可用的本地测试运行器（Vitest / Jest / Node）。" : "No local test runner found (Vitest / Jest / Node).";
  if (/GODOT_BINARY_REQUIRED/.test(error)) return zh ? "未找到 Godot 可执行文件，请安装 Godot 4 或设置 GODOT_BIN 环境变量。" : "Godot executable not found. Install Godot 4 or set GODOT_BIN.";
  if (/VERSION|PROJECT_REQUIRED/.test(error)) return zh ? "找不到项目指定版本的 Unity 或团结引擎。" : "Matching Unity or Tuanjie Editor unavailable.";
  if (/REPORT/.test(error)) return zh ? "未取得与所选测试完全一致的报告。请检查项目测试配置。" : "No matching report. Check project test settings.";
  return zh ? "无法确认测试结果。请检查本机运行器或编辑器状态。" : "No confirmed result. Check the runner or Editor state.";
}

interface Options {
  workspace?: string;
  path: string;
  domain?: StructureDomain;
  runner?: string;
  scope?: string;
  revision?: string;
  expected: Map<string, number>;
  onReport: (report?: EditModeReport) => void;
  onBusy: (busy: boolean) => void;
}

/** Nothing executes on mount, on model output, or on opening a saved board.
 * The selected names and workspace stay fixed across preflight and approval. */
export function useCanvasEditMode({ workspace, path, domain, runner, scope, revision, expected, onReport, onBusy }: Options) {
  const isJs = domain === "typescript";
  const isGodot = domain === "gdscript";
  const commandFor = (names: string[]) => isJs
    ? jsTestCommand(runner || "node:test", names)
    : isGodot
      ? godotTestCommand(runner || "GUT", scope || "", names)
      : editModeCommand(names);
  const [stage, setStage] = useState<"idle" | "checking" | "confirm" | "running">("idle");
  const [error, setError] = useState("");
  const [details, setDetails] = useState<Record<string, string>>({});
  const active = useRef<AbortController | null>(null);
  const selection = useRef<string[]>([]);
  const dispatched = useRef(false);
  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);
  const finish = () => {
    active.current = null;
    dispatched.current = false;
    setStage("idle");
    onBusy(false);
  };
  const prepare = async (names: string[]) => {
    if (active.current || !workspace || !revision || !names.length) return;
    const controller = new AbortController();
    active.current = controller;
    selection.current = names;
    onBusy(true);
    setError("");
    setStage("checking");
    try {
      const command = commandFor(names);
      const policy = await shellPermissionPreflight(command, workspace);
      if (active.current !== controller) return;
      if (policy.command !== command || !["ask", "allow"].includes(policy.decision)) throw Error("DENIED");
      setStage("confirm");
    } catch (e) {
      if (active.current !== controller) return;
      setError(String(e));
      finish();
    }
  };
  const run = async () => {
    const controller = active.current;
    if (stage !== "confirm" || !controller || !workspace || !revision || dispatched.current) return;
    dispatched.current = true;
    const names = selection.current;
    setDetails({});
    onReport(undefined);
    setStage("running");
    try {
      const op = isJs ? "canvas_run_js_tests" : isGodot ? "canvas_run_godot_tests" : "canvas_run_editmode";
      const result = await runUnityEditorOperation(op, {
        workspace, path, revision, names,
        permissionApproval: { command: commandFor(names), scope: "once", approvedAtMs: Date.now() },
      }, controller.signal, Date.now() + (isJs ? 120_000 : isGodot ? 180_000 : 300_000)) as { report: EditModeReport; details: Record<string, string> };
      if (active.current !== controller) return;
      if (result.report?.revision !== revision || Object.keys(result.report.cases).length !== names.length ||
          names.some(n => {
            const cases = result.report.cases[n];
            return !Array.isArray(cases) || cases.length !== expected.get(n) ||
              cases.some(s => !["passed", "failed", "skipped", "inconclusive"].includes(s));
          })) throw Error("REPORT");
      setDetails(result.details);
      onReport(result.report);
    } catch (e) {
      if (active.current === controller) setError(controller.signal.aborted ? "CANCELED" : String(e));
    } finally {
      if (active.current === controller) finish();
    }
  };
  const cancel = () => {
    active.current?.abort();
    if (stage !== "running") finish();
  };
  return { stage, details, error, prepare, run, cancel };
}
