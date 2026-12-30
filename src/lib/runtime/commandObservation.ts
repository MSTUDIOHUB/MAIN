import { isReadOnlyShellInspectionToolCall, tokenizeSimpleShellSegment } from "../repetitionGuard";
import { splitShellSegments } from "../validationContract";
import type { RuntimeV2Command } from "./contracts";
import type { RuntimeV2EventDraft } from "./events";
import { runtimeV2ObservationDigest } from "./evidenceVersion";

type Receipt = Extract<RuntimeV2EventDraft, { type: "tool.completed" }>;
export interface CommandObservation {
  readonly kind: "inconclusive" | "empty" | "discovery" | "content";
  readonly reason?: "empty_socket_probe";
  readonly digest?: string;
}

/** Exit status belongs to the shell. A pipeline or command list may have lost
 * a stage's exit status. No error-string matching or reinterpretation of stderr
 * as a process verdict. This classification is for inspection only. */
export function inspectCommandOutput(args: Record<string, unknown>, stdout: string, stderr: string): CommandObservation | undefined {
  if (args.background || !isReadOnlyShellInspectionToolCall("run_command", args)) return;
  const command = String(args.command || args.cmd || "");
  const { segments } = splitShellSegments(command, "inspection");
  const masked = segments.slice(1).some(s => s.connector !== "and");
  if (masked && stderr.trim()) return { kind: "inconclusive" };
  if (segments.every(s => /^(?:echo|printf|cd)(?:\s|$)/.test(s.command))) return { kind: "empty" };
  const lines = stdout.slice(0, 32000).split(/\r?\n/).map(line => line.trim()).filter(line => /[\p{L}\p{N}]/u.test(line));
  if (!lines.length) return { kind: "empty" };
  // A source excerpt exposes content independently of a previous search.
  // Directory listings and filename-only matches still share a discovery window.
  const content = segments.some((s, i) => {
    // In inspection mode a pipe separates stages with connector "start".
    if (i > 0 && s.connector === "start") return false;
    const [program, ...args] = tokenizeSimpleShellSegment(s.command) ?? [];
    if (!args.length) return false;
    if (/^(?:cat|head|tail|sed)$/.test(program!)) return true;
    return /^(?:rg|grep)$/.test(program!) && !args.some(arg =>
      /^-[a-zA-Z]*[lLcq][a-zA-Z]*$|^--(?:files(?:-with(?:out)?-match(?:es)?)?|count(?:-matches)?|quiet)$/.test(arg));
  });
  return { kind: content ? "content" : "discovery", digest: runtimeV2ObservationDigest([...new Set(lines)].sort()) };
}

/** Legacy receipts lack separate channels. Only use their bounded output to
 * guide recovery; never derive validation authority from transcript text. */
export function commandObservation(command: RuntimeV2Command | undefined, event: Receipt): CommandObservation | undefined {
  if (command?.payload.toolName !== "run_command" || event.status !== "succeeded" || event.receiptOrigin === "replayed") return;
  if (event.commandObservation) return event.commandObservation;
  const body = event.modelContent ?? "";
  if (!/^exitCode: 0(?:\r?\n|$)/.test(body)) return;
  const [out, err] = body.replace(/^exitCode: 0\s*/, "").split(/(?:^|\r?\n)stderr:\r?\n/, 2);
  return inspectCommandOutput(command.payload.arguments as Record<string, unknown> || {},
    out.replace(/^stdout:\r?\n/, ""), err || "");
}
