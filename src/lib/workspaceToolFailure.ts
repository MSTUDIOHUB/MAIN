import { RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS, RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS } from "./runtime-v2/contracts";

export type WorkspaceToolFailureCode =
  | "workspace_rollback_incomplete"
  | "path_out_of_workspace"
  | "target_not_found"
  | "target_is_directory"
  | "target_inaccessible"
  | "invalid_glob_pattern"
  | "invalid_search_regex"
  | "read_failed"
  | "browser_runtime_unavailable"
  | "browser_service_not_ready"
  | "subagent_path_limit_exceeded"
  | "subagent_path_invalid"
  | "subagent_duplicate_or_overlap"
  | "subagent_optional_proposal_rejected"
  | "subagent_capacity_unavailable"
  | "subagent_insufficient_runway"
  | "subagent_write_unauthorized"
  | "subagent_wait_handle_not_found"
  | "subagent_schedule_failed"
  | "unity_project_fragment"
  | "isolated_test_invalid_input"
  | "shell_workspace_path_escape"
  | "shell_bracket_test"
  | "shell_pathname_expansion"
  | "shell_variable_expansion"
  | "shell_working_directory_change"
  | "shell_multiline_command"
  | "mutation_target_lease_mismatch"
  | "mutation_source_lease_missing"
  | "mutation_source_text_mismatch";

export interface ClassifiedWorkspaceToolFailure {
  readonly code: WorkspaceToolFailureCode;
  readonly failureKind: "target_invalid" | "execution_failed" | "not_authorized";
}

export interface WorkspaceToolFailureCopy {
  readonly cardMessage: string;
  readonly modelHint: string;
}

const shellFailureCodes = new Map<string, WorkspaceToolFailureCode>([
  ["trusted_execution::BracketTest", "shell_bracket_test"],
  ["trusted_execution::PathnameExpansion", "shell_pathname_expansion"],
  ["trusted_execution::WorkingDirectoryChange", "shell_working_directory_change"],
  ["trusted_execution::WorkspacePathEscape", "shell_workspace_path_escape"],
  ["trusted_execution::VariableExpansion", "shell_variable_expansion"],
  ["trusted_execution::Newline", "shell_multiline_command"],
]);

const batchFileCheck = `python3 -c 'from pathlib import Path; print([(f, Path(f).is_file()) for f in ("a.ts", "b.ts")])'`;

/** Use only the guard's structured rule, never guesses based on command text. */
export function shellInputCorrection(rule: string, language: "zh" | "en", toolName: string) {
  const code = shellFailureCodes.get(rule);
  if (code) return { code, hint: describeWorkspaceToolFailure(code, language, toolName)?.modelHint };
  const zh = language === "zh";
  switch (rule) {
    case "trusted_execution::CommandSubstitution":
      return { code: "trusted_execution_rejected", hint: zh
        ? "先单独执行内部命令，再将返回值作为字面量参数传入。"
        : "Run the inner command separately and use its returned value as a literal argument." };
    case "trusted_execution::NestedShell":
    case "trusted_execution::UnsupportedControlOperator":
    case "trusted_execution::BackgroundExecution":
      return { code: "trusted_execution_rejected", hint: zh
        ? "请直接调用目标程序，移除嵌套 Shell、分组、大括号展开和后台 &。"
        : "Invoke the program directly without a nested shell, grouping, brace expansion or background &." };
  }
}

/** Classify read-tool filesystem/path errors into durable failureReasonCode values.
 * Inspects explicit Rust/tool prefixes and inner WorkspacePathError messages BEFORE
 * looking at localized wrapper phrases so path escapes and permission errors never
 * masquerade as missing files. */
export function classifyWorkspaceReadFailure(rawError: unknown): ClassifiedWorkspaceToolFailure {
  const message = rawError instanceof Error ? rawError.message : String(rawError || "");
  if (/^glob 模式(?:错误[:：]|不允许)/.test(message)) {
    return { code: "invalid_glob_pattern", failureKind: "target_invalid" };
  }
  if (/^无效正则表达式[:：]/.test(message)) {
    return { code: "invalid_search_regex", failureKind: "target_invalid" };
  }
  if (
    /^READ_PATH_OUT_OF_WORKSPACE:/i.test(message) ||
    /(?:escapes canonical workspace|路径越界[：:]|禁止访问工作区之外)/i.test(message)
  ) {
    return { code: "path_out_of_workspace", failureKind: "target_invalid" };
  }
  if (
    /^FILE_READ_NOT_REGULAR:/i.test(message) ||
    /^(?:目标不是(?:普通)?文件|is a directory|EISDIR)/i.test(message) ||
    /(?:目标不是(?:普通)?文件|working directory is not a directory|not a file|is a directory)/i.test(message)
  ) {
    return { code: "target_is_directory", failureKind: "target_invalid" };
  }
  if (
    /^READ_PARENT_NOT_DIRECTORY:/i.test(message)
  ) {
    return { code: "target_not_found", failureKind: "target_invalid" };
  }
  if (
    /^READ_TARGET_NOT_FOUND:/i.test(message) ||
    /(?:workspace path is missing|no such file or directory|ENOENT|os error 2|(?:^|[:：\s])(?:目标)?路径不存在[：:])/i.test(message)
  ) {
    return { code: "target_not_found", failureKind: "target_invalid" };
  }
  if (
    /^READ_TARGET_INACCESSIBLE:/i.test(message) ||
    /(?:permission denied|operation not permitted|EACCES|EPERM|invalid workspace root|无法访问目标路径|路径越界、不存在或无法访问)/i.test(message)
  ) {
    return { code: "target_inaccessible", failureKind: "execution_failed" };
  }
  if (/(?:目标路径不存在|文件不存在|找不到指定的文件)/i.test(message)) {
    return { code: "target_not_found", failureKind: "target_invalid" };
  }
  return { code: "read_failed", failureKind: "execution_failed" };
}

export function attachFailureReasonCode<T extends Error>(
  error: T,
  code: WorkspaceToolFailureCode,
): T & { failureReasonCode: WorkspaceToolFailureCode } {
  return Object.assign(error, { failureReasonCode: code });
}

export function readFailureReasonCode(error: unknown): WorkspaceToolFailureCode | undefined {
  if (error && typeof error === "object" && "failureReasonCode" in error) {
    const code = (error as { failureReasonCode?: unknown }).failureReasonCode;
    return typeof code === "string" && code.trim() ? (code.trim() as WorkspaceToolFailureCode) : undefined;
  }
  return undefined;
}

export function describeWorkspaceToolFailure(
  code: string | undefined,
  language: "zh" | "en",
  toolName?: string,
): WorkspaceToolFailureCopy | undefined {
  const normalized = String(code || "").trim();
  if (!normalized) return undefined;
  const zh = language === "zh";
  switch (normalized) {
    case "isolated_test_invalid_input":
      return {
        cardMessage: zh ? "局部测试输入未通过检查，测试未执行。" : "The local test did not run. Check the supplied inputs.",
        modelHint: "Correct the supplied inputs or send a new fixture. No process ran.",
      };
    case "browser_runtime_unavailable":
      return {
        cardMessage: zh ? "无头浏览器运行时不可用，验证未执行。" : "Browser validation did not run because the headless runtime is unavailable.",
        modelHint: "Check the app's browser runtime before retrying; no page assertions ran.",
      };
    case "browser_service_not_ready":
      return {
        cardMessage: zh ? "本地页面服务尚未就绪，浏览器验证未执行。" : "Browser validation did not run because the local service was unreachable.",
        modelHint: "Check the approved local service and port readiness without changing the assertion.",
      };
    case "shell_requires_managed_service":
      return {
        cardMessage: zh ? "常驻服务或监听命令不能由一次性命令工具启动，进程未启动。" : "This tool cannot start a persistent server or watcher. No process was started.",
        modelHint: "Use an existing service or a finite check within the current permissions.",
      };
    case "trusted_execution_rejected":
      return {
        cardMessage: zh ? "命令未通过运行前检查，验证未执行。" : "The command failed preflight. Validation did not run.",
        modelHint: "Use a bounded project check or a structured file assertion for static checks.",
      };
    case "shell_validation_policy_denied":
      return {
        cardMessage: zh ? "命令被工作区权限规则拒绝，验证未执行。" : "Workspace permissions denied the command. Validation did not run.",
        modelHint: "Use an authorized project check or a structured file assertion for static checks.",
      };
    case "contract_validation_reused":
      return {
        cardMessage: zh ? "已复用当前版本的通过回执。" : "Reused a passing receipt for this workspace version.",
        modelHint: "Continue from the existing pass.",
      };
    case "workspace_file_assertion_unavailable":
      return {
        cardMessage: zh ? "部分文件无法检查，静态验证未完成。" : "Some files could not be checked. Static validation is incomplete.",
        modelHint: "Check the exact path, file type, and workspace permissions before retrying.",
      };
    case "path_out_of_workspace":
      return {
        cardMessage: zh ? "路径越界，禁止访问当前工作区之外的路径。" : "Path escapes the workspace boundary and cannot be accessed.",
        modelHint: "Only use workspace-relative paths inside the project root.",
      };
    case "target_not_found":
      return {
        cardMessage: zh ? "目标路径不存在，需先通过目录列表确认真实文件名。" : "Target path does not exist; inspect the directory listing to confirm the filename.",
        modelHint: "Call list_directory or glob_search on the parent folder instead of guessing filenames.",
      };
    case "target_is_directory":
      return {
        cardMessage: zh ? "目标是目录而非普通文件，需改用目录或搜索工具查看。" : "Target is a directory or non-regular file; use list_directory instead.",
        modelHint: "Call list_directory on directories instead of read_file.",
      };
    case "target_inaccessible":
      return {
        cardMessage: zh ? "目标路径无法访问（权限受限或文件系统错误）。" : "Target path cannot be accessed due to permissions or an I/O error.",
        modelHint: "Check workspace permissions or choose another readable file.",
      };
    case "invalid_glob_pattern":
      return {
        cardMessage: zh ? "每次用一个工作区相对模式，如 src/**/*.ts。多个目录请分开搜索。" : "Use one workspace-relative glob per call, such as src/**/*.ts. Search separate directories individually.",
        modelHint: "Pass one workspace-relative pattern such as src/**/*.ts. Use ** as an entire segment. Split {a,b} alternatives across calls. No absolute paths or '..' even with Full Access. For an authorized external folder use list_directory if available.",
      };
    case "invalid_search_regex":
      return {
        cardMessage: zh ? "搜索表达式无效。请使用 Rust 正则，查找原文时转义特殊字符。" : "Invalid Rust regex. Escape special characters for a literal search.",
        modelHint: "Use a Rust regex in query, without lookaround or backreferences. For literal text escape regex metacharacters. Set path to an exact file or directory.",
      };
    case "read_failed":
      return {
        cardMessage: zh ? "读取目标失败，原始错误已保留在调试详情中。" : "Reading the target failed; details are preserved in debug diagnostics.",
        modelHint: "Inspect the error message before retrying.",
      };
    case "subagent_path_limit_exceeded":
      return {
        cardMessage: zh
          ? `子任务路径超限。只读最多 ${RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS} 字符，写入最多 ${RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS} 个。`
          : `A read scope may contain up to ${RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS} characters. A child can write up to ${RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS} authorized paths.`,
        modelHint: `Narrow the assignment to one question. Use at most ${RUNTIME_V2_SUBAGENT_READ_SCOPE_CHARS} characters for read-only paths or ${RUNTIME_V2_SUBAGENT_MAX_WRITE_PATHS} authorized files for implementation.`,
      };
    case "subagent_path_invalid":
      return {
        cardMessage: zh ? "子智能体路径包含工作区根目录、越界或非法路径，需改为精确相对路径。" : "Subagent scope contains root, escaping, or invalid paths; use narrow relative paths.",
        modelHint: "Provide narrow workspace-relative paths (never '.', '/', or '..').",
      };
    case "subagent_duplicate_or_overlap":
      return {
        cardMessage: zh ? "子智能体任务与现有子任务重复或写入范围重叠。" : "Subagent duplicates an existing task or overlaps an active write scope.",
        modelHint: "Delegate a genuinely distinct task/scope or continue parent work.",
      };
    case "subagent_optional_proposal_rejected":
      return {
        cardMessage: zh ? "本次可选子任务未派发，主线程继续处理。" : "The optional child was skipped; parent work continues.",
        modelHint: "Continue in the parent, or propose a separate deliverable supported by current primary evidence.",
      };
    case "subagent_capacity_unavailable":
      return {
        cardMessage: zh ? "当前模型通道不支持并发派发子智能体，由主线程直接继续。" : "Current model lane has no child capacity; continue in the parent run.",
        modelHint: "Proceed directly in the parent thread without spawning subagents.",
      };
    case "subagent_insufficient_runway":
      return {
        cardMessage: zh ? "当前轮次剩余时间不足以安全启动新子智能体。" : "Insufficient remaining time to start a new subagent safely.",
        modelHint: "Complete the work directly in the parent thread.",
      };
    case "subagent_write_unauthorized":
      return {
        cardMessage: zh ? "子智能体写入范围未获当前执行契约或源码版本授权。" : "Subagent write scope is not authorized by the current contract or source versions.",
        modelHint: "Only delegate approved write targets with valid source coverage.",
      };
    case "subagent_wait_handle_not_found":
      return {
        cardMessage: zh ? "指定的子智能体句柄不存在或已结束，无需继续等待。" : "Requested subagent handle does not match an active child.",
        modelHint: "Check active handles or continue with results already in context.",
      };
    case "subagent_schedule_failed":
      return {
        cardMessage: zh ? "派发子智能体未能通过运行时校验，请调整范围或由主线程继续。" : "Subagent scheduling failed validation; adjust scope or continue in parent.",
        modelHint: "Adjust the task scope or continue directly in the parent.",
      };
    case "unity_project_fragment":
      return {
        cardMessage: zh ? "当前目录仅包含 Unity 源码片段（缺少完整工程），自动编译检查未执行。" : "Workspace contains a Unity source fragment without a full project; compiler check was not run.",
        modelHint: "Do not probe external compilers; verify edits against read_file sources.",
      };
    case "shell_workspace_path_escape":
      if (toolName === "browser_evaluate") {
        return {
          cardMessage: zh ? "启动服务的路径超出工作区。" : "Server startup path is outside the workspace.",
          modelHint: "Use a workspace-relative start_cwd and keep all start_command paths inside the project.",
        };
      }
      if (toolName === "run_isolated_test") {
        return {
          cardMessage: zh ? "命令引用了隔离目录外的路径或包含 ..，未执行。请直接使用临时目录内的相对路径。" : "Command referenced a path outside the staging directory or used '..'. Use relative paths under the staging root.",
          modelHint: zh ? "请直接使用临时目录根下的相对路径，不含 ..。" : "Use relative paths under the staging root without '..'.",
        };
      }
      return {
        cardMessage: zh
          ? "命令引用了当前工作区外部路径，或相对当前生效 cwd 越界，未执行。请使用留在工作区内的相对路径。"
          : "Command references a path outside the canonical workspace relative to its effective cwd (workspace root when omitted) and was not executed.",
        modelHint: zh
          ? "路径从生效 cwd 解析，默认工作区根目录 .。请使用留在工作区内的相对路径。"
          : "Paths resolve relative to the effective cwd (workspace root '.' when omitted). Use workspace-relative paths that remain inside the project root (or run from the workspace root '.').",
      };
    case "shell_bracket_test":
      return {
        cardMessage: zh ? "受限 Shell 不支持 [ ] 或 [[ ]] 条件判断。检查单个文件可用 test -f 加确切路径。" : "Shell bracket tests are unsupported. Use test -f with a literal file path.",
        modelHint: toolName === "run_isolated_test"
          ? "Use test -f with a literal staged path or put the checks in a script in files."
          : zh
          ? `单个目标用 test -f src/a.ts 或 test -d src。不要用 Shell 循环、[ ] 或 $变量。批量检查可用 ${batchFileCheck}`
          : `Use test -f src/a.ts or test -d src for a literal path. Avoid shell loops, [ ] and $variables. To check multiple files use ${batchFileCheck}`,
      };
    case "shell_pathname_expansion":
      return {
        cardMessage: zh ? "受限 Shell 不展开通配符。请传确切路径，或将模式作为带引号的参数交给 find、grep 等程序。" : "Shell globs are disabled. Pass exact paths or quote patterns for programs such as find and grep.",
        modelHint: toolName === "run_isolated_test"
          ? "List staged paths explicitly or match files inside a test script in files. The shell will not expand quoted globs."
          : zh
          ? "工作区路径可用 glob_search，搜索内容可用 grep_search。Shell 中传确切路径，或让程序匹配带引号的模式，如 find src -name '*.ts' 或 grep -r --include='*.ts' 'TODO' src。引号不会让 ls 或 cat 展开路径。"
          : "Use exact paths, glob_search for workspace paths or grep_search for text when available. Quote patterns for programs that interpret them, e.g. find src -name '*.ts' or grep -r --include='*.ts' 'TODO' src. Quoting a glob does not expand it for ls or cat.",
      };
    case "shell_variable_expansion":
      if (toolName === "browser_evaluate" || toolName === "run_isolated_test") {
        return {
          cardMessage: zh ? "请直接传入参数值，双引号中的 Shell 变量也会被拒绝。" : "Use literal values. Shell variables are blocked even in double quotes.",
          modelHint: "Use literal arguments without shell variables or $?. Double quotes still allow expansion.",
        };
      }
      return {
        cardMessage: zh
          ? "受限 Shell 不支持变量或退出码展开（如 $? / $VAR）。run_command 会自动捕获并返回退出码，无需在命令末尾追加 $?；其他参数请使用字面量。"
          : "Shell variable or exit-code expansion (such as $? or $VAR) is not permitted. run_command automatically captures and returns the exit code, so do not append $?; pass literal arguments instead.",
        modelHint: zh
          ? "run_command 会自动捕获并返回退出码，请移除 $?。双引号中的 $变量 也会展开，请直接传值，批量检查可用单引号包裹的 python3 -c 或 node -e 代码。"
          : "run_command captures and returns the exit code automatically. Appending $? is unnecessary and disallowed. Even double-quoted $variables expand. Use literals or single-quoted code with python3 -c or node -e for loops.",
      };
    case "shell_working_directory_change":
      if (toolName === "browser_evaluate") {
        return {
          cardMessage: zh ? "请用 start_cwd 指定服务目录，从 start_command 中移除 cd。" : "Set start_cwd for the server and remove cd from start_command.",
          modelHint: "Set start_cwd to the workspace-relative service directory and use a direct start_command without cd.",
        };
      }
      if (toolName === "run_isolated_test") {
        return {
          cardMessage: zh ? "隔离测试不允许使用 cd 且没有 cwd 参数。请从临时目录根直接引用工作区相对路径，或将脚本写入 files。" : "Isolated tests do not allow cd and have no cwd parameter. Reference staged relative paths from the staging root or place a script in files.",
          modelHint: zh ? "隔离测试没有 cwd 参数，请从临时目录根直接引用相对路径，不要 cd。"
            : "Isolated tests have no cwd parameter. Use staged relative paths from the staging root without cd.",
        };
      }
      return {
        cardMessage: zh ? "受限 Shell 不允许直接 cd 切换目录，请通过 cwd 参数指定工作区相对目录。" : "Direct cd is not permitted; set the cwd parameter to a workspace-relative directory.",
        modelHint: zh ? "把工作区相对目录填入 run_command 的 cwd 字段，移除 cd。" : "Set run_command cwd to a workspace-relative path instead of using cd.",
      };
    case "shell_multiline_command":
      if (toolName === "browser_evaluate") {
        return {
          cardMessage: zh ? "请用单行 start_command 启动本地服务，目录填在 start_cwd。" : "Use one line for start_command and set start_cwd separately.",
          modelHint: "Use a single service command in start_command. Set start_cwd separately. Omit heredocs and background &.",
        };
      }
      if (toolName === "run_isolated_test") {
        return {
          cardMessage: zh ? "隔离测试命令必须为单行（不支持多行 heredoc）。请将多行脚本写入 files 后单行运行。" : "Isolated test commands must be a single line (heredocs are not permitted). Place multi-line scripts in files.",
          modelHint: zh ? "隔离测试命令必须为单行。请将多行脚本放入 files，移除 heredoc。" : "Use a single shell line. Place multi-line test scripts in files without a heredoc.",
        };
      }
      return {
        cardMessage: zh ? "Shell 命令需写在一行。写文件请用 write_file，程序的多行输入请填入 input。" : "Use one shell line. Use write_file for file contents or input for multiline stdin.",
        modelHint: zh
          ? "如果要新建文件，直接用当前可用的 write_file(path, content)，将多行原文放入 content，去掉 cat 和 EOF 包装。程序输入放入 run_command.input。内联代码用 python3 -c 或 node -e 的单引号参数。依赖步骤可用 &&，不要用 heredoc。"
          : "To create a file, use write_file(path, content) if available, with just the file text, omitting cat and EOF. Pass stdin in run_command.input. For inline code use a single-quoted python3 -c or node -e argument. Join dependent commands with &&. No heredoc.",
      };
    case "mutation_target_lease_mismatch":
    case "mutation_source_lease_missing":
      return {
        cardMessage: zh ? "当前请求缺少目标文件的最新版本源码上下文，需先读取最新片段后再修改。" : "Target file's current-version source is not visible in this request; read the target before editing.",
        modelHint: "Read the target file's current version before proposing an edit.",
      };
    case "mutation_source_text_mismatch":
      return {
        cardMessage: zh ? "待替换内容与当前可见源码不完全匹配，未写入修改。" : "The original text did not match the visible source. No changes were written.",
        modelHint: "Copy exact current lines from the latest visible source before retrying.",
      };
    default:
      return undefined;
  }
}
