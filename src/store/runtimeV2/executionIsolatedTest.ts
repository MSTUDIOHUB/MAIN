import { runIsolatedTest } from "../../lib/ipc";
import { verifyIsolatedTestOutput } from "../../lib/isolatedTest";
import { compactRecursiveTrace, isolatedFailureSignal } from "../../lib/isolatedTestDiagnostic";
import type { RuntimeV2Command, RuntimeV2EventDraft } from "../../lib/runtime-v2";
import { redactTerminalCredentials } from "../../lib/terminalCredentials";
import type { RuntimeV2ToolAuthorizationResult } from "./executionAuthorizationContext";
import { recordToolResultHistory, runtimeV2ValidationEvidenceVersion, toolCompletionFor, toolResultContentForModel } from "./executionEvidence";
import { isolatedFixtureId } from "../../lib/runtime-v2/isolatedTestFixture";
import { boundedRuntimeV2ToolContent } from "./executionText";
import { executeRuntimeV2ToolWithDeadline, logRuntimeV2ToolDeadline } from "./executionToolDeadline";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

export async function executeIsolatedTest(
  ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, args: Record<string, unknown>,
  target: string, authorization: RuntimeV2ToolAuthorizationResult, signal: AbortSignal,
  window: { readonly parallelReadCount: number; readonly maxWindowChars?: number },
): Promise<RuntimeV2EventDraft> {
  const toolName = "run_isolated_test";
  const workspace = ports.context.runWorkspace;
  const { isolatedRequest: request, shellPermissionApproval: approval } = authorization;
  if (!authorization.allowed || !workspace || !request || !approval?.requestDigest ||
      approval.scope !== "once" || approval.command !== request.command) {
    throw new Error("Missing isolated test authorization.");
  }
  const controller = new AbortController();
  const started = ports.now();
  const cancel = () => controller.abort();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // Native execution owns the requested timeout, process termination and
    // cleanup. A lifecycle deadline also cancels that operation by its own ID.
    const output = await executeRuntimeV2ToolWithDeadline({
      toolName, lifecycleDeadlineAt: ports.lifecycleDeadlineAt, now: ports.now,
      activity: { toolName, target, run: command.run, commandKey: command.idempotencyKey, signal, validation: false },
      onTimeout: (timeoutMs, boundary) => {
        cancel();
        logRuntimeV2ToolDeadline({ ports, command, toolName, target: null, timeoutMs, boundary });
      },
      task: async () => {
        const result = await runIsolatedTest(workspace, request, approval, controller.signal);
        const receipt = { ...verifyIsolatedTestOutput(result, request, approval),
          fixtureId: isolatedFixtureId(ports.context.runScopeKey?.trim() || workspace, command.run, request) };
        ports.logStoreEvent("runtime_v2_isolated_test_finished", {
          turnId: command.run.turnId, runId: command.run.runId, commandKey: command.idempotencyKey,
          requestDigest: receipt.requestDigest, sourceCount: receipt.sources.length, sourcesCurrent: receipt.sourcesCurrent,
          outcome: receipt.outcome, exitCode: receipt.exitCode, cleanupVerified: receipt.cleanup.verified,
          fixtureId: receipt.fixtureId, reusedInputs: args.retry_from !== undefined,
          diagnosticKind: receipt.diagnostic?.kind, diagnosticCode: receipt.diagnostic?.kind === "compiler" ? receipt.diagnostic.code : undefined,
          diagnosticOrigin: receipt.diagnostic?.kind === "compiler" ? receipt.diagnostic.origin : undefined,
        });
        const compact = receipt.diagnostic?.kind === "stack_overflow" ? compactRecursiveTrace : (s: string) => s;
        return {
          isolatedTest: receipt, success: result.success, timedOut: result.timedOut, exitCode: result.exitCode,
          ...(result.launchError ? { launchError: redactTerminalCredentials(result.launchError) } : {}),
          stdout: compact(redactTerminalCredentials(result.stdout)), stderr: compact(redactTerminalCredentials(result.stderr)),
          stdoutTruncated: result.stdoutTruncated, stderrTruncated: result.stderrTruncated,
        };
      },
    });
    signal.throwIfAborted();
    const { isolatedTest } = output;
    const failure = !isolatedTest.cleanup.verified ? "cleanup_unconfirmed"
      : !isolatedTest.sourcesCurrent ? "source_changed"
      : !["output_matched", "exited_zero"].includes(isolatedTest.outcome) ? isolatedTest.outcome
      : !output.success ? "process_failed" : undefined;
    const status = failure ? "failed" : "succeeded";
    const completion = toolCompletionFor(ports, command, toolName, args, target, output, status,
      failure ? "execution_failed" : undefined, undefined, undefined, failure && `isolated_test_${failure}`);
    // Generic shell formatting drops the staging and cleanup receipt. Keep
    // these facts ahead of untrusted process output, even in a small window.
    const mismatch = isolatedTest.outcome === "output_mismatch" && typeof request.expectedStdout === "string"
      ? {
          expected_stdout: request.expectedStdout.slice(0, 200),
          actual_stdout: output.stdout.slice(0, 200),
          trailing_newline_only: output.stdout === `${request.expectedStdout}\n` || request.expectedStdout === `${output.stdout}\n`,
          inherited_from_retry: args.retry_from !== undefined && args.expected_stdout === undefined,
        }
      : undefined;
    const mismatchNote = mismatch?.trailing_newline_only
      ? `expected_stdout is compared verbatim including trailing newline (\\n).${mismatch.inherited_from_retry ? " Note: expected_stdout was inherited from retry_from." : ""}`
      : mismatch?.inherited_from_retry
        ? "Note: expected_stdout was inherited from retry_from; pass expected_stdout explicitly to update it."
        : undefined;
    const content = boundedRuntimeV2ToolContent(toolName, [
      JSON.stringify({ test_id: isolatedTest.fixtureId, outcome: isolatedTest.outcome,
        cleanup_verified: isolatedTest.cleanup.verified, sources_current: isolatedTest.sourcesCurrent,
        diagnostic: isolatedTest.diagnostic, sources: request.sources.map(item => item.path),
        temporary_files: request.files.map(item => item.path), stdout_truncated: output.stdoutTruncated,
        stderr_truncated: output.stderrTruncated,
        ...(mismatch ? { output_mismatch: mismatch } : {}) }),
      "Temporary files exist only in MAIN's isolated directory. No workspace cleanup is needed. To revise, use retry_from=test_id and edits.",
      ...(mismatchNote ? [mismatchNote] : []),
      toolResultContentForModel(output),
    ].join("\n"), ports.context.runtimeContextBudget, window);
    recordToolResultHistory({ ports, command, toolName, target, status, content,
      runtimeToolReceipt: authorization.approvalRequiredCapability ? "user_approved" : "executed" });
    ports.logStoreEvent("runtime_v2_tool_execution_completed", {
      turnId: command.run.turnId, runId: command.run.runId, commandKey: command.idempotencyKey,
      commandKind: command.kind, sessionKey: command.run.sessionKey, toolName, target: null,
      status, ioElapsedMs: ports.now() - started, effectKind: "observation", mutationCommitted: false,
      effectCommitted: false, validationPassed: null, evidenceVersions: [],
    });
    const signalText = isolatedFailureSignal(isolatedTest.diagnostic, output.stdout, output.stderr);
    return completion.type === "tool.completed" ? {
      ...completion, isolatedTest, ...(failure ? { diagnosticVersion: runtimeV2ValidationEvidenceVersion(
        signalText ? { exitCode: output.exitCode, error: signalText } : output) } : {}),
    } : completion;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
