import type { IsolatedTestRequest } from "./isolatedTest";

export type IsolatedTestDiagnostic =
  | { kind: "compiler"; code: string; origin?: "temporary" | "source"; path?: string; line?: number }
  | { kind: "stack_overflow" | "failure_reported" };

const failureLine = /^(?:FAIL(?:ED)?\b|(?:\w+\.)*AssertionError\b)/i;
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");

/** A diagnostic describes process output, never a verdict about the project.
 * Only paths present in the approved packet can appear in progress UI. */
export function isolatedTestDiagnostic(request: IsolatedTestRequest, stdout: string, stderr: string): IsolatedTestDiagnostic | undefined {
  const text = plain(stderr + "\n" + stdout);
  const inputs = [
    ...request.files.map(file => ({ path: file.path, origin: "temporary" as const })),
    ...request.sources.map(file => ({ path: file.path, origin: "source" as const })),
  ];
  let fallback: IsolatedTestDiagnostic | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const compiler = /:\s*(?:fatal\s+)?error\s+([a-z]+\d+)\b/i.exec(line);
    if (compiler) {
      const code = compiler[1]!.toUpperCase();
      const label = line.slice(0, compiler.index).trim();
      const position = /\((\d+)(?:,\d+)*\)$/.exec(label);
      const location = label.slice(0, position?.index).replace(/\\/g, "/").trim();
      const file = inputs.find(item => item.path === location) ??
        inputs.filter(item => location.endsWith("/" + item.path)).sort((a, b) => b.path.length - a.path.length)[0];
      const row = Number(position?.[1]);
      return { kind: "compiler", code, ...file, ...(Number.isSafeInteger(row) && row > 0 ? { line: row } : {}) };
    }
    if (/^(?:stack overflow\b|(?:uncaught )?(?:rangeerror: maximum call stack size exceeded|recursionerror:))/i.test(line)) {
      return { kind: "stack_overflow" };
    }
    if (failureLine.test(line)) fallback = { kind: "failure_reported" };
  }
  return fallback;
}

/** Recovery compares the observed failure, not a random staging directory,
 * the harness text or a constant SDK warning printed to the other stream. */
export function isolatedFailureSignal(issue: IsolatedTestDiagnostic | undefined, stdout: string, stderr: string) {
  if (issue?.kind === "compiler") return JSON.stringify(issue);
  if (issue?.kind === "failure_reported") {
    return plain(stderr + "\n" + stdout).split(/\r?\n/).map(line => line.trim()).filter(line => failureLine.test(line)).join("\n");
  }
}

/** Keep a complete cycle and the tail of a recursive trace. Never compact
 * the stream used for output comparison or remove distinct frames. */
export function compactRecursiveTrace(text: string): string {
  const lines = text.split("\n");
  const seen = new Map<string, number>();
  const result: string[] = [];
  for (let index = 0; index < lines.length;) {
    const frame = lines[index]!;
    const previous = seen.get(frame);
    if (previous !== undefined) {
      const period = index - previous;
      let end = index;
      while (end < lines.length && lines[end] === lines[end - period]) end++;
      const omitted = end - index - (end - index) % period;
      if (omitted) {
        result.push("[Previous " + period + " stack frames repeated " + omitted / period + " additional times]");
        index += omitted;
        seen.clear();
        continue;
      }
      // Preserve an incomplete match verbatim without rescanning it.
      while (index < end) result.push(lines[index++]!);
      seen.clear();
      continue;
    }
    if (/^\s*at\s+\S/.test(frame)) seen.set(frame, index);
    else seen.clear();
    result.push(frame);
    index++;
  }
  return result.join("\n");
}
