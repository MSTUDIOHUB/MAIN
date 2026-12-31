import type { TurnAggregateV1 } from "./aggregate";
import { getShellToolCwd } from "../toolExecutionContract";
import { normalizeValidationWorkspaceCwd } from "../validationContract";
import { deriveRuntimeV2ExecutionContract, runtimeV2ExecutionContractMutationTargets, scheduledCommandsByKey } from "./executionContract";
import { deriveRuntimeV2ExecutionContractMutationCoverage } from "./executionContractCoverage";
import { sameRuntimeV2File } from "./fileIdentity";
import { abbreviatedTaskCommand, legacyTaskNamesCommand } from "./turnTaskCommands";
import { taskSourceIndex, inspectionCoverage, type TaskSourceIndex } from "./turnTaskTargets";
import { pendingTurnTaskTargets, taskChangeTargets, type latestTurnTaskReceipt, type RuntimeV2TurnTaskItem } from "./turnTaskReceipt";
import { latestRuntimeV2WorkspaceChange, runtimeV2DeliveredWorkspacePaths } from "./validationReceipt";

function formatTargetLabels(paths: readonly string[], language: "zh" | "en"): string {
  const baseCounts = new Map<string, number>();
  for (const path of paths) {
    const base = path.split("/").pop() || path;
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }
  const labels = paths.map((path) => {
    const base = path.split("/").pop() || path;
    return (baseCounts.get(base) || 0) === 1 ? base : path;
  });
  const shown = labels.slice(0, 3);
  if (labels.length <= 3) {
    return shown.join(language === "zh" ? "、" : ", ");
  }
  return language === "zh"
    ? `${shown.join("、")}等 ${labels.length} 个文件`
    : `${shown.join(", ")} (+${labels.length - 3} more)`;
}

function shortCommand(cmd: string): string {
  const trimmed = cmd.trim();
  if (!trimmed) return "";
  return trimmed.length > 64 ? `${trimmed.slice(0, 61)}...` : trimmed;
}

function isVerifyLikeTask(task: RuntimeV2TurnTaskItem): boolean {
  if (task.command) return true;
  if (task.kind === "compile" || task.kind === "verify") return true;
  if (/^(?:编译|compile\b|recompile\b|验证|运行测试|运行验证|verify\b|validate\b|run tests\b)/i.test(task.title)) {
    return true;
  }
  return legacyTaskNamesCommand(task.title);
}

function hasStaleCommandRun(
  aggregate: TurnAggregateV1,
  commandText: string,
  cwd: string | undefined,
  latestMutationSequence: number | null,
): boolean {
  if (latestMutationSequence === null) return false;
  const runId = aggregate.run?.identity.runId;
  const workspace = aggregate.turn.workspaceKey;
  const normalizedCommand = commandText.trim();
  const normalizedCwd = normalizeValidationWorkspaceCwd(cwd, workspace);
  if (!normalizedCommand || !normalizedCwd) return false;
  const commands = scheduledCommandsByKey(aggregate);
  for (const event of aggregate.events) {
    if (event.type !== "tool.completed" && event.type !== "validation.completed") continue;
    if (runId && event.run.runId !== runId) continue;
    if (event.sequence > latestMutationSequence) continue;
    const scheduled = commands.get(event.idempotencyKey);
    if (scheduled?.payload.toolName !== "run_command") continue;
    const args = scheduled.payload.arguments as Record<string, unknown> | undefined;
    const ranCommand = typeof args?.command === "string" ? args.command.trim() : "";
    const ranCwd = args && normalizeValidationWorkspaceCwd(getShellToolCwd(args), workspace);
    if (ranCommand === normalizedCommand && ranCwd === normalizedCwd) {
      return true;
    }
  }
  return false;
}

/** Derive concise, receipt-backed explanations for unchecked tasks. Never
 * reads assistant prose or modifies task statuses. */
export function annotateTurnTaskReasons(input: {
  readonly aggregate: TurnAggregateV1;
  readonly tasks: readonly RuntimeV2TurnTaskItem[];
  readonly sources?: TaskSourceIndex;
  readonly submitted?: ReturnType<typeof latestTurnTaskReceipt>;
  readonly language: "zh" | "en";
}): RuntimeV2TurnTaskItem[] {
  const { aggregate, tasks, language } = input;
  const zh = language === "zh";
  const isTerminal =
    aggregate.run?.status === "completed" ||
    Boolean(aggregate.terminalOutcome);

  const showReason = (task: RuntimeV2TurnTaskItem) => task.status !== "completed" &&
    (isTerminal || !!task.dependencyState || !["pending", "in_progress", "applied"].includes(task.status));
  if (!tasks.some(showReason)) return [...tasks];

  const workspace = aggregate.turn.workspaceKey;
  const contract = deriveRuntimeV2ExecutionContract(aggregate);
  const contractMutationTargets = contract ? runtimeV2ExecutionContractMutationTargets(contract) : [];
  const coverage = contract
    ? deriveRuntimeV2ExecutionContractMutationCoverage(aggregate)
    : {
        committedTargets: runtimeV2DeliveredWorkspacePaths(aggregate),
        satisfiedAbsentTargets: [] as string[],
        pendingTargets: pendingTurnTaskTargets(aggregate),
        latestMutationSequence: latestRuntimeV2WorkspaceChange(aggregate)?.sequence ?? null,
      };
  const settled = [...coverage.committedTargets, ...coverage.satisfiedAbsentTargets];
  const sources = input.sources ?? taskSourceIndex(aggregate);
  const resultKind = aggregate.terminalOutcome?.resultKind;

  return tasks.map((task): RuntimeV2TurnTaskItem => {
    if (!showReason(task)) return task;
    if (!isTerminal && task.dependencyState && (task.status === "pending" || task.status === "in_progress")) {
      return { ...task, statusReason: task.dependencyState === "read_only"
        ? (zh ? "已读取目标文件，可先做只读分析" : "Target sources available for read-only analysis")
        : (zh ? "等待前置任务或所需的源码证据" : "Awaiting prerequisites or source evidence") };
    }
    const explain = (reasonCode: RuntimeV2TurnTaskItem["reasonCode"], statusReason: string) => ({ ...task, reasonCode, statusReason });
    if (task.status === "no_change") return explain("no_change", task.reason!);
    if (task.status === "skipped") return task.reason ? explain("skipped", task.reason) : task;
    if (task.status === "canceled") return explain("canceled", zh ? "本轮已停止，未继续执行" : "Turn stopped before this task finished");
    if ((task.status === "blocked" || task.status === "failed") && task.reason) return explain(task.status, task.reason);
    if (task.reasonCode === "unverified") return explain("unverified", zh
      ? "仅有清单自述，尚未关联读取、修改或命令回执" : "Reported complete without linked read, edit or command receipts.");
    if (task.evidenceIds || abbreviatedTaskCommand(task.command)) return explain("missing_receipt", zh
      ? "尚未匹配当前版本的完整命令回执" : "No complete set of current command receipts matched.");
    if (task.kind === "inspect" && (task.targets?.length || task.directories?.length)) {
      const { unread, openScopes, inspected } = inspectionCoverage(task, sources);
      const parts = [
        inspected && (zh ? `已读取 ${inspected} 个文件` : `Read ${inspected} file${inspected === 1 ? "" : "s"}`),
        !!unread.length && (zh ? `尚未读取 ${formatTargetLabels(unread, language)}` : `Still unread — ${formatTargetLabels(unread, language)}`),
        !!openScopes.length && (zh ? `${formatTargetLabels(openScopes, language)}/ 的检查范围待确认`
          : `Coverage unconfirmed for ${formatTargetLabels(openScopes, language)}/`),
      ].filter(Boolean);
      if (parts.length) return explain(inspected ? "inspection_partial" : "missing_reads", parts.join(zh ? "，" : " · "));
    }

    // 1. Change task with unedited targets
    const changeTargets = taskChangeTargets(task);
    if (changeTargets?.length) {
      const missing = changeTargets.filter(
        (path) => !settled.some((item) => sameRuntimeV2File(path, item, workspace)),
      );
      if (missing.length > 0) {
        const names = formatTargetLabels(missing, language);
        const removedFromContract =
          contract !== null &&
          missing.every(
            (path) => !contractMutationTargets.some((allowed) => sameRuntimeV2File(allowed, path, workspace)),
          );
        if (removedFromContract) {
          return {
            ...task,
            reasonCode: "scope_changed",
            statusReason: zh
              ? `目标文件未修改（已从执行契约移除）：${names}`
              : `Target not modified (removed from execution contract): ${names}`,
          };
        }
        const stale = missing.filter(path => sources.sources.has(path) && !sources.currentReads.has(path));
        if (stale.length && task.status !== "partial") {
          const changed = formatTargetLabels(stale, language);
          return explain("stale_read", zh ? "读取后内容已变化，需复核 " + changed
            : "Changed since inspection, review again — " + changed);
        }
        const allInspected = missing.every((path) =>
          sources.sources.has(path),
        );
        return {
          ...task,
          reasonCode: allInspected ? "inspected_unchanged" : "missing_edits",
          statusReason: allInspected
            ? (zh ? `已检查但未修改目标文件：${names}` : `Inspected target was not modified: ${names}`)
            : (zh ? `未修改目标文件：${names}` : `Target file was not modified: ${names}`),
        };
      }
    }

    // 2. Changes applied awaiting final verification
    if (task.status === "applied") {
      return {
        ...task,
        reasonCode: "unverified",
        statusReason: zh ? "代码已修改，但尚未完成最终验证" : "Changes applied, awaiting final verification",
      };
    }

    // 4. Compile / verify / command task
    if (isVerifyLikeTask(task)) {
      const cmd = task.command ? shortCommand(task.command) : "";
      if (task.status === "failed") {
        return {
          ...task,
          reasonCode: task.status,
          statusReason: cmd
            ? (zh ? `命令执行失败：${cmd}` : `Command failed: ${cmd}`)
            : (zh ? "验证检查未通过" : "Verification check failed"),
        };
      }
      if (task.status === "blocked") {
        return {
          ...task,
          reasonCode: task.status,
          statusReason: cmd
            ? (zh ? `检查受阻：${cmd}` : `Check blocked: ${cmd}`)
            : (zh ? "验证环境不可用或检查受阻" : "Verification check is blocked or unavailable"),
        };
      }
      if (!task.command && coverage.pendingTargets.length > 0) {
        return {
          ...task,
          statusReason: zh
            ? "前置修改尚未全部完成，缺少相应验证回执"
            : "Some edits are pending and their verification is unconfirmed",
        };
      }
      if (task.command) {
        const stale = hasStaleCommandRun(aggregate, task.command, task.cwd, coverage.latestMutationSequence);
        return {
          ...task,
          reasonCode: stale ? "stale_validation" : "not_run",
          statusReason: stale
            ? (zh ? `最新修改后未重新执行：${cmd}` : `Not re-run after latest edit: ${cmd}`)
            : (zh ? `未执行命令：${cmd}` : `Command was not run: ${cmd}`),
        };
      }
      if (legacyTaskNamesCommand(task.title)) {
        return {
          ...task,
          statusReason: zh
            ? `未检测到命令成功回执：${task.title}`
            : `No successful command receipt recorded: ${task.title}`,
        };
      }
      return {
        ...task,
        statusReason: zh
          ? "缺少与当前修改匹配的验证回执"
          : "No matching verification receipt for current changes",
      };
    }

    // 5. Terminal outcome / generic fallback
    if (resultKind === "canceled") {
      return { ...task, statusReason: zh ? "本轮已停止，未继续执行" : "Turn stopped before this task ran" };
    }
    if (resultKind === "blocked") {
      return { ...task, statusReason: zh ? "本轮因受阻暂停，尚未完成" : "Turn paused due to a blocker" };
    }
    if (resultKind === "error") {
      return { ...task, statusReason: zh ? "本轮执行出错中断" : "Turn stopped due to an execution error" };
    }
    if (resultKind === "partial") {
      return { ...task, statusReason: zh ? "本轮部分交付结束，此项尚未完成" : "Turn ended with partial delivery" };
    }
    if (resultKind === "success") {
      return {
        ...task,
        reasonCode: "missing_receipt",
        statusReason: task.kind === "change"
          ? (zh ? "未检测到对应的文件修改或产物回执" : "No matching file change or artifact receipt recorded")
          : (zh ? "缺少对应的完成回执" : "No completion receipt recorded"),
      };
    }
    return task;
  });
}
