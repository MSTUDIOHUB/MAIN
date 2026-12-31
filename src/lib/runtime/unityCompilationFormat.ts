import type { UnityCompilationResult } from "./unityCompilationContract";

export function unityCompilerLocation(result: UnityCompilationResult): string {
  const first = result.diagnostics?.[0];
  if (!first || typeof first.file !== "string" || !first.file || !/^[A-Z]+\d+$/.test(first.code)) return "";
  return `${first.file}${first.line > 0 ? `:${first.line}` : ""} · ${first.code}`;
}

export function unityEditorCheckSourceSummary(result: UnityCompilationResult, language: "zh" | "en"): string | undefined {
  if (result.source === "dotnet_roslyn") {
    const zh = language === "zh";
    const label = result.status === "passed" ? (zh ? "静态编译通过" : "static compilation passed")
      : result.status === "failed" ? (zh ? "静态编译失败" : "static compilation failed")
        : zh ? "静态编译不可用" : "static compilation unavailable";
    return [`.NET C# ${label}`, unityCompilerLocation(result)].filter(Boolean).join(" · ");
  }
  if (result.source === "unity_mcp") return language === "zh" ? "Unity MCP 已调用" : "Unity MCP called";
  if (result.source !== "unity_cli" && result.source !== "unity_editor_batch") return;
  const zh = language === "zh";
  const route = result.source === "unity_cli" ? "Unity CLI" : zh ? "Unity 批处理" : "Unity Editor batch mode";
  if (result.status === "passed") return zh ? `${route} 已验证` : `Verified by ${route}`;
  if (result.status === "failed") {
    const label = zh ? `${route} 检查未通过` : `${route} check failed`;
    return [label, unityCompilerLocation(result)].filter(Boolean).join(" · ");
  }
  if (result.status === "unavailable" && result.source === "unity_editor_batch") {
    return [zh ? "Unity 批处理未取得编译结论" : "No Unity batch compile verdict",
      result.batchAttempts && result.batchAttempts > 1 && (zh ? `已尝试 ${result.batchAttempts} 次` : `${result.batchAttempts} attempts`),
      Number.isInteger(result.batchExitCode) && (zh ? `退出码 ${result.batchExitCode}` : `exit ${result.batchExitCode}`),
    ].filter(Boolean).join(" · ");
  }
}

export function unityCompilationMessage(result: UnityCompilationResult): string {
  const diagnostics = result.diagnostics?.map(diagnostic =>
    `${diagnostic.file ? `${diagnostic.file}:${diagnostic.line}:${diagnostic.column} ` : ""}${diagnostic.code} ${diagnostic.message}`.trim()) ?? [];
  const count = result.errorCount;
  const gap = count !== undefined && count > diagnostics.length
    ? "Showing " + diagnostics.length + " of " + count + " reported errors. Additional diagnostics unavailable."
    : count === undefined && diagnostics.length >= 12
      ? "Diagnostic limit reached. Further errors may be omitted." : "";
  return [result.message, gap, ...diagnostics].filter(Boolean).join("\n");
}

export function readyUnityEditorRoute(
  result: UnityCompilationResult,
  observation: unknown,
): string | null {
  if (result.status !== "unavailable" || !observation || typeof observation !== "object") return null;
  const { route, pid, version } = observation as { route?: unknown; pid?: number; version?: unknown };
  if (typeof version !== "string" || !version) return null;
  const connectionIssue = /^UNITY_(?:EDITOR_UNREACHABLE|EDITOR_INSTANCE_CHANGED|EDITOR_NOT_READY|CLI_UNAVAILABLE):/.test(result.message || "");
  if (route === "closed") return result.kind !== "shader_import" && connectionIssue ? `closed:${version}` : null;
  if (route !== "connected" || !Number.isSafeInteger(pid) || Number(pid) <= 0) return null;
  const changedInstance = result.editorPid != null && result.editorPid !== pid;
  const opened = result.editor === "closed";
  return connectionIssue || changedInstance || opened ? `connected:${version}:${pid}` : null;
}
