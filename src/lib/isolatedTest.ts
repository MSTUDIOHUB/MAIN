import type { ShellPermissionApproval, TerminalCommandOutput } from "./ipc";
import { sha256Hex } from "./sha256";
import { isolatedTestDiagnostic, type IsolatedTestDiagnostic } from "./isolatedTestDiagnostic";

export interface IsolatedTestSource {
  readonly path: string;
  readonly version: string;
}

export interface IsolatedTestRequest {
  readonly sources: readonly IsolatedTestSource[];
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly command: string;
  readonly timeoutMs?: number;
  readonly description: string;
  readonly expectedStdout?: string;
}

export interface IsolatedTestOutput extends TerminalCommandOutput {
  readonly requestDigest: string;
  readonly sources: readonly IsolatedTestSource[];
  readonly sourcesCurrent: boolean;
  readonly canceled: boolean;
  readonly launchError?: string;
  readonly cleanup: { readonly verified: boolean; readonly error?: string };
}

export interface IsolatedTestReceipt {
  readonly fixtureId?: string;
  readonly diagnostic?: IsolatedTestDiagnostic;
  readonly requestDigest: string;
  readonly sources: readonly IsolatedTestSource[];
  readonly sourcesCurrent: boolean;
  readonly exitCode: number;
  readonly outcome: "launch_failed" | "canceled" | "timed_out" | "process_failed" |
    "output_mismatch" | "output_unavailable" | "output_matched" | "exited_zero";
  readonly expectedOutputDigest?: string;
  readonly cleanup: IsolatedTestOutput["cleanup"];
}

export function verifyIsolatedTestOutput(
  output: IsolatedTestOutput, request: IsolatedTestRequest, approval: ShellPermissionApproval,
): IsolatedTestReceipt {
  if (!output || !approval.requestDigest || output.requestDigest !== approval.requestDigest ||
      !Array.isArray(output.sources) || output.sources.length !== request.sources.length ||
      request.sources.some(({ path, version }, i) => path !== output.sources[i]?.path || version !== output.sources[i]?.version) ||
      typeof output.sourcesCurrent !== "boolean" || typeof output.cleanup?.verified !== "boolean" ||
      typeof output.success !== "boolean" || typeof output.canceled !== "boolean" ||
      typeof output.timedOut !== "boolean" || !Number.isInteger(output.exitCode) ||
      typeof output.stdout !== "string" || typeof output.stderr !== "string") {
    throw new Error("INVALID_ISOLATED_TEST_RECEIPT: execution and cleanup unconfirmed.");
  }
  // Only a declared comparison against the complete stream has an assertion
  // verdict. Neither the script nor its logs can attest to a test count.
  const expected = request.expectedStdout;
  const outcome = output.canceled ? "canceled" : output.timedOut ? "timed_out"
    : output.launchError ? "launch_failed" : output.exitCode !== 0 ? "process_failed"
    : typeof expected !== "string" ? "exited_zero" : output.stdoutTruncated !== false ? "output_unavailable"
    : output.stdout === expected ? "output_matched" : "output_mismatch";
  const diagnostic = outcome === "process_failed" ? isolatedTestDiagnostic(request, output.stdout, output.stderr) : undefined;
  return {
    requestDigest: output.requestDigest, sources: request.sources, sourcesCurrent: output.sourcesCurrent,
    exitCode: output.exitCode, outcome, cleanup: output.cleanup,
    ...(diagnostic ? { diagnostic } : {}),
    ...(typeof expected === "string" ? { expectedOutputDigest: sha256Hex(expected) } : {}),
  };
}

export function isolatedTestOutcomeLabel(outcome: IsolatedTestReceipt["outcome"], language: "zh" | "en") {
  const zh = language === "zh";
  const labels = zh
    ? { launch_failed: "未能启动", canceled: "已取消", timed_out: "超时", process_failed: "测试进程失败",
        output_mismatch: "输出与预期不符", output_unavailable: "输出不完整，无法核对", output_matched: "输出断言通过",
        exited_zero: "进程正常退出，未核对断言" }
    : { launch_failed: "failed to start", canceled: "canceled", timed_out: "timed out", process_failed: "process failed",
        output_mismatch: "output mismatch", output_unavailable: "incomplete output", output_matched: "output matched",
        exited_zero: "exited successfully without a verified assertion" };
  return labels[outcome];
}

export function isolatedTestResultLabel(test: IsolatedTestReceipt, language: "zh" | "en") {
  const zh = language === "zh";
  const issue = test.diagnostic;
  let status = isolatedTestOutcomeLabel(test.outcome, language);
  if (test.outcome === "process_failed") {
    if (issue?.kind === "compiler") {
      const origin = issue.origin === "temporary" ? (zh ? "临时文件" : "Test file")
        : issue.origin === "source" ? (zh ? "源码副本" : "Source copy") : (zh ? "编译诊断" : "Compiler");
      const target = issue.path && issue.path.split("/").pop();
      status = [origin, target && issue.line ? target + ":" + issue.line : target, issue.code].filter(Boolean).join(" ");
    } else if (issue?.kind === "stack_overflow") status = zh ? "测试进程栈溢出" : "Test process stack overflow";
    else if (issue?.kind === "failure_reported") status = zh ? "测试输出报告失败" : "Test output reported a failure";
    else status += zh ? `（退出码 ${test.exitCode}）` : ` (exit ${test.exitCode})`;
  }
  return status;
}

export function isolatedTestStatus(test: IsolatedTestReceipt, language: "zh" | "en", live = false) {
  const zh = language === "zh";
  const status = isolatedTestResultLabel(test, language);
  if (live && test.cleanup.verified) return status;
  const cleanup = test.cleanup.verified ? (zh ? "临时目录已清理" : "directory removed")
    : (zh ? "清理未确认，可能有残留" : "cleanup unconfirmed, files may remain");
  return [status, cleanup].join(zh ? "，" : ", ");
}
