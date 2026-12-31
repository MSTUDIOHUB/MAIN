import { canonicalJson } from "../canonicalJson";
import type { IsolatedTestRequest } from "../isolatedTest";
import { sha256Hex } from "../sha256";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2RunIdentity } from "./contracts";
import { isIsolatedTestAttempt } from "./validationAttempt";

type Args = Record<string, unknown>;
type Fixture = Pick<IsolatedTestRequest, "files" | "expectedStdout" | "timeoutMs"> & { sources: readonly string[] };

/** A reference identifies the exact reusable inputs, not the native approval.
 * Never read the previous process's working tree or generated output. */
export function isolatedFixtureId(workspace: string, run: RuntimeV2RunIdentity, request: Omit<IsolatedTestRequest, "command" | "description">): string {
  return sha256Hex(canonicalJson([workspace, run, request.files, request.sources, request.expectedStdout ?? null, request.timeoutMs ?? null]));
}

function materialize(args: Args, base?: Fixture): Fixture {
  const { files = [], sources = base?.sources ?? [], edits = [] } = args;
  if (!Array.isArray(files) || !Array.isArray(sources) || !sources.every(path => typeof path === "string") ||
      !Array.isArray(edits) || (edits.length && !base)) {
    throw new Error("Use source paths and temporary files. Edits require retry_from from a completed local check.");
  }
  const inputs = new Map((base?.files ?? []).map(file => [file.path, file.content]));
  const replaced = new Set<string>();
  for (const file of files) {
    if (typeof file?.path !== "string" || typeof file.content !== "string" || replaced.has(file.path)) {
      throw new Error("Provide path and content once per temporary file.");
    }
    replaced.add(file.path);
    inputs.set(file.path, file.content);
  }
  for (const edit of edits) {
    const { path, search_text: search, replace_text: replacement } = edit ?? {};
    const text = inputs.get(path);
    if (typeof path !== "string" || text === undefined || typeof search !== "string" || !search ||
        typeof replacement !== "string") {
      throw new Error("Edit only a temporary file with path, nonempty search_text and replace_text. Workspace sources are copies.");
    }
    const index = text.indexOf(search);
    if (index < 0 || text.lastIndexOf(search) !== index) {
      throw new Error(`Match one exact block of ${JSON.stringify(path)} or supply that file in files. No test ran.`);
    }
    inputs.set(path, text.slice(0, index) + replacement + text.slice(index + search.length));
  }
  if (!inputs.size && !sources.length) throw new Error("Provide files, sources or retry_from for the isolated check.");
  const sourceSet = new Set<string>();
  const duplicateSources = new Set<string>();
  for (const path of sources) {
    if (sourceSet.has(path)) duplicateSources.add(path);
    sourceSet.add(path);
  }
  if (duplicateSources.size) {
    throw new Error(`Duplicate source path(s): ${[...duplicateSources].join(", ")}. List each workspace source once.`);
  }
  const overlapping = [...inputs.keys()].filter(path => sourceSet.has(path));
  if (overlapping.length) {
    throw new Error(
      base
        ? `Temporary file path(s) overlap with workspace sources inherited from retry_from: ${overlapping.join(", ")}. Omit copied workspace sources from files, or use edits only on temporary test scripts.`
        : `Temporary file path(s) overlap with workspace sources: ${overlapping.join(", ")}. Keep staged sources and temporary files at distinct relative paths.`,
    );
  }
  const expected = args.expected_stdout === undefined ? base?.expectedStdout : args.expected_stdout;
  const timeout = args.timeout_ms === undefined ? base?.timeoutMs : args.timeout_ms;
  if ((expected !== undefined && typeof expected !== "string") ||
      (timeout !== undefined && (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout <= 0))) {
    throw new Error("Expected stdout must be a string and timeout_ms a positive integer.");
  }
  return {
    files: Array.from(inputs, ([path, content]) => ({ path, content })), sources,
    ...(typeof expected === "string" ? { expectedStdout: expected } : {}),
    ...(typeof timeout === "number" ? { timeoutMs: timeout } : {}),
  };
}

/** Walk only the requested lineage, backwards, so a failed/denied request,
 * another attempt or a later edit cannot become a template by accident. */
export function resolveIsolatedFixture(state: Pick<TurnAggregateV1, "turn" | "events" | "run">, args: Args): Fixture {
  if (args.retry_from === undefined) return materialize(args);
  const run = state.run?.identity;
  if (!run || state.run?.status !== "running" || typeof args.retry_from !== "string" || !args.retry_from) {
    throw new Error("Specify a test_id from this active run as retry_from.");
  }
  const chain: { args: Args; sources: IsolatedTestRequest["sources"]; id: string }[] = [];
  let wanted: unknown = args.retry_from;
  let key: string | undefined;
  let sources: IsolatedTestRequest["sources"] | undefined;
  for (let i = state.events.length - 1; i >= 0 && wanted !== undefined; --i) {
    const event = state.events[i]!;
    if (!("run" in event) || !isSameCanonicalRunIdentity(event.run, run)) continue;
    if (!key && isIsolatedTestAttempt(event) && event.isolatedTest.fixtureId === wanted &&
        (event.status === "failed" || event.status === "succeeded")) {
      key = event.idempotencyKey;
      sources = event.isolatedTest.sources;
    } else if (key && sources && event.type === "command.scheduled" && event.command.idempotencyKey === key &&
        event.command.kind === "execute_tool" && event.command.payload.toolName === "run_isolated_test" &&
        isSameCanonicalRunIdentity(event.command.run, run)) {
      const prior = event.command.payload.arguments as Args | undefined;
      if (!prior || typeof wanted !== "string") break;
      chain.push({ args: prior, sources, id: wanted });
      wanted = prior.retry_from;
      key = undefined;
    }
  }
  if (wanted !== undefined) throw new Error("Unknown retry_from. Use a completed local check in this run or provide new inputs.");
  let base: Fixture | undefined;
  for (const item of chain.reverse()) {
    base = materialize(item.args, base);
    if (canonicalJson(base.sources) !== canonicalJson(item.sources.map(source => source.path)) ||
        isolatedFixtureId(state.turn.workspaceKey, run, { ...base, sources: item.sources }) !== item.id) {
      throw new Error("The prior temporary inputs cannot be verified. Provide new inputs.");
    }
  }
  return materialize(args, base);
}
