import { isProjectBaselineIgnoredPath, isProjectBaselineSensitivePath, isProjectMetadataPath, type ProjectBaselineContext } from "./projectBaseline";
import { analyzeValidationCommand, normalizeValidationWorkspaceCwd, validationPathArgument,
  type FiniteValidationCommandCapability } from "./validationContract";

type ProjectCheck = {
  command: string;
  manifestPath: string;
  manifestVersion: string;
  capability: FiniteValidationCommandCapability;
};

type LanguageRule = {
  sources: RegExp;
  manifests?: RegExp;
  project?: string;
  file?: string;
  hint?: string;
};

const dotnet = /\.(?:cs|fs|fsi|vb)$/i;
const typescript = /\.[cm]?tsx?$/i;
const rules: readonly LanguageRule[] = [
  { sources: /\.rs$/, manifests: /^Cargo\.toml$/, project: "cargo check --workspace --all-targets",
    hint: "Run cargo test for the affected crate when behavior matters." },
  { sources: /\.go$/, manifests: /^go\.mod$/, project: "go test ./..." },
  { sources: /\.pyi?$/, manifests: /^(?:pyproject\.toml|pytest\.ini)$/, file: "python3 -m py_compile",
    hint: "Use the project's pytest or unittest suite for behavior." },
  { sources: /\.(?:java|kt|kts)$/, manifests: /^(?:pom\.xml|build\.gradle(?:\.kts)?)$/,
    hint: "Run mvn test or gradle test in the owning module, preferring its declared wrapper." },
  { sources: /\.swift$/, manifests: /^Package\.swift$/, project: "swift build --build-tests", file: "swiftc -typecheck",
    hint: "Use swift test for package tests." },
  { sources: /\.dart$/, manifests: /^pubspec\.yaml$/, project: "dart analyze ." },
  { sources: /\.cs$/, manifests: /\.(?:csproj|slnx?)$/i },
  { sources: /\.(?:fs|fsi)$/, manifests: /\.(?:fsproj|slnx?)$/i },
  { sources: /\.vb$/, manifests: /\.(?:vbproj|slnx?)$/i },
  { sources: typescript, manifests: /^tsconfig\.json$/, project: "tsc --noEmit --project ./tsconfig.json",
    hint: "Prefer the declared type-check and test scripts. For standalone TypeScript use tsc --noEmit with the correct compiler options." },
  { sources: /\.[cm]?js$/, file: "node --check", hint: "Use the declared test runner for behavior." },
  { sources: /\.(?:jsx|vue|svelte)$/, hint: "Run the project's declared build and component tests." },
  { sources: /\.rb$/, manifests: /^Gemfile$/, file: "ruby -c", hint: "Use the configured RSpec or Minitest suite for behavior." },
  { sources: /\.php$/, manifests: /^composer\.json$/, file: "php -l", hint: "Use the configured PHPUnit suite for behavior." },
  { sources: /\.(?:sh|bash)$/, file: "bash -n", hint: "Match the shell to the shebang." },
  { sources: /\.zsh$/, file: "zsh -n" },
  { sources: /\.(?:c|h|m)$/, file: "cc -fsyntax-only", hint: "Use project flags and build the affected translation units." },
  { sources: /\.(?:cpp|cc|cxx|hpp|hh|hxx|mm)$/, file: "c++ -fsyntax-only",
    hint: "Use project flags, then run the affected build and tests." },
];

function ruleFor(path: string) {
  return rules.find(rule => rule.sources.test(path.toLowerCase()));
}

const UNITY_COMPILED_OR_IMPORTED_ASSET_RE =
  /\.(?:shader|cginc|hlsl|asmdef|asmref|unity|prefab|uxml|uss)$/i;
const PROJECT_VALIDATION_MANIFEST_NAME_RE =
  /^(?:package\.json|tsconfig(?:\.[^/]+)?\.json|Cargo\.toml|go\.mod|pyproject\.toml|pytest\.ini|pom\.xml|build\.gradle(?:\.kts)?|Package\.swift|pubspec\.yaml|Gemfile|composer\.json)$/i;
const DOTNET_PROJECT_MANIFEST_RE = /\.(?:csproj|fsproj|vbproj|slnx?)$/i;

/** Return true when a workspace path belongs to an executable/compiled language,
 * Unity compiled/imported asset, or build/test manifest that requires validation. */
export function hasExecutableLanguageValidationRule(path: string): boolean {
  const normalized = String(path || "").replace(/\\/g, "/").trim();
  if (!normalized) return false;
  if (ruleFor(normalized)) return true;
  if (UNITY_COMPILED_OR_IMPORTED_ASSET_RE.test(normalized)) return true;
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  return PROJECT_VALIDATION_MANIFEST_NAME_RE.test(basename) ||
    DOTNET_PROJECT_MANIFEST_RE.test(basename);
}

const proseExtension = /\.(?:md|markdown|rst|adoc|asciidoc|org)$/i;
const proseName = /^(?:readme|changelog|changes|license|notice|authors|contributing|todo)(?:\.txt)?$/i;

/** Discard ambiguous intake metadata. A reference in the prompt never becomes
 * a write target, but an unnamed output must not silently erase a named one. */
export function documentTargetsMatchRequest(request: string, targets: readonly (string | null)[]): boolean {
  const named = new Set(targets.filter(path => path !== null));
  for (const path of named) {
    const start = request.indexOf(path);
    if (start < 0 || /[\w./\\-]$/.test(request.slice(0, start)) ||
        /^(?:[\w/\\-]|\.\w)/.test(request.slice(start + path.length))) return false;
  }
  if (!targets.includes(null)) return true;
  const mentions = request.match(/[\p{L}\p{N}_.@/\\-]+/gu) || [];
  return !mentions.some(token => {
    const path = token.replace(/\.$/, "");
    const name = path.split(/[\\/]/).pop() || "";
    return !named.has(path) && (proseName.test(name) ||
      name.lastIndexOf(".") > 0 && (proseExtension.test(name) || /\.txt$/i.test(name)));
  });
}

/** Format is only a guard. The admitted task must independently establish the document's role. */
export function isNonExecutableDocumentPath(path: string, namedDocument = false): boolean {
  const normalized = path.replace(/\\/g, "/").trim();
  if (!normalized || hasExecutableLanguageValidationRule(normalized) || isProjectMetadataPath(normalized)) return false;
  const name = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (proseExtension.test(name) || proseName.test(name)) return true;
  // Generic text can also be a dependency manifest, fixture or other input.
  return namedDocument && /\.txt$/i.test(name) && !/(?:^|\/)(?:requirements|constraints)(?:[./_-]|$)/i.test(normalized);
}

function isUnitySource(path: string): boolean {
  return /(?:^|\/)(?:Assets|Packages)\//i.test(path);
}

function isUnityProject(baseline: ProjectBaselineContext) {
  return baseline.facts.runtimes?.some(runtime => runtime.name === "unity" || runtime.name === "tuanjie") ||
    [...baseline.anchors, ...baseline.topology].some(entry =>
      /(?:^|\/)(?:ProjectSettings\/ProjectVersion\.txt|Packages\/manifest\.json)$|\.(?:asmdef|asmref|unity)$/i.test(entry.path));
}

function directory(path: string) {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

/** Return suggestions only. The runtime still checks permission, manifest
 * freshness and current mutation versions and needs an actual tool receipt. */
export function projectLanguageChecks(baseline: ProjectBaselineContext, paths: readonly string[]): ProjectCheck[] {
  if (!paths.length) return [];
  const normalize = (path: string) => normalizeValidationWorkspaceCwd(path, baseline.workspace.canonicalPath);
  const manifests = new Set(baseline.anchors.map(anchor => anchor.path));
  for (const item of baseline.topology) if (item.kind === "file") manifests.add(item.path);
  const groups = new Map<string, { rule: LanguageRule; version: string; files: Set<string> }>();
  for (const raw of paths) {
    if (!raw || raw !== raw.trim()) return [];
    const path = normalize(raw);
    if (!path || !validationPathArgument(path) || isProjectBaselineIgnoredPath(path) || isProjectBaselineSensitivePath(path)) return [];
    const rule = ruleFor(path);
    if (!rule?.manifests) return [];
    if (dotnet.test(path) && (isUnitySource(path) || isUnityProject(baseline))) return [];
    const owns = (name: string) => path.startsWith(directory(normalize(name) ?? ""));
    if (typescript.test(path) && [...manifests].some(name => /(^|\/)package\.json$/.test(name) && owns(name))) return [];
    // A nearer manifest seen in the tree but omitted from the bounded content
    // snapshot is not permission to run an unrelated parent project's checks.
    const candidates = [...manifests].filter(name => rule.manifests!.test(name.slice(directory(name).length)) && owns(name));
    const depth = Math.max(...candidates.map(name => directory(name).length));
    let nearest = candidates.filter(name => directory(name).length === depth);
    if (dotnet.test(path) && nearest.length > 1) nearest = nearest.filter(name => /\.slnx?$/i.test(name));
    if (nearest.some(name => name.endsWith("pytest.ini"))) nearest = nearest.filter(name => name.endsWith("pytest.ini"));
    const anchor = baseline.anchors.find(item => item.path === nearest[0]);
    if (!anchor || nearest.length !== 1 || !/^sha256-[a-f0-9]{64}$/.test(anchor.contentHash) ||
        anchor.provenance !== "workspace_file" || !validationPathArgument(anchor.path)) return [];
    const group = groups.get(anchor.path) ?? { rule, version: anchor.contentHash, files: new Set<string>() };
    const file = validationPathArgument(path.slice(depth));
    if (!file) return [];
    group.files.add(file);
    groups.set(anchor.path, group);
  }

  const options: ProjectCheck[] = [];
  for (const [manifestPath, { rule, version, files }] of groups) {
    const prefix = directory(manifestPath);
    const name = manifestPath.slice(prefix.length);
    const hasWrapper = (tool: string) => baseline.topology.some(item => item.kind === "file" && item.path === prefix + tool);
    let command = rule.project;
    if (/\.(?:csproj|fsproj|vbproj|slnx?)$/i.test(name)) command = "dotnet build " + validationPathArgument(name) + " --nologo";
    else if (name === "pom.xml") command = (hasWrapper("mvnw") ? "./mvnw" : "mvn") + " test";
    else if (name.startsWith("build.gradle")) command = (hasWrapper("gradlew") ? "./gradlew" : "gradle") + " test --no-daemon";
    else if (name === "pytest.ini") command = "python3 -m pytest -q";
    else if (rule.file === "python3 -m py_compile") command = rule.file + " " + [...files].join(" ");
    else if (!command && rule.file) command = [...files].map(file => rule.file + " " + file).join(" && ");
    if (!command || command.length > 4096) return [];
    if (prefix) command = "cd " + validationPathArgument(prefix.slice(0, -1)) + " && " + command;
    const spec = analyzeValidationCommand(command).spec;
    if (spec?.kind !== "finite_command") return [];
    options.push({ command, manifestPath, manifestVersion: version, capability: spec.capability });
  }
  return options;
}

/** File checks are examples for the model, never authority or evidence.
 * Do not interpolate unsupported paths or suggest an Editor launch. */
export function sourceValidationHints(paths: readonly string[]): string[] {
  const hints = new Set<string>();
  const seen = new Set<LanguageRule>();
  const unity = paths.some(path => isUnitySource(path.replace(/\\/g, "/")));
  for (const input of paths) {
    const path = input.replace(/\\/g, "/");
    const rule = ruleFor(path);
    if (!rule || seen.has(rule)) continue;
    seen.add(rule);
    if (dotnet.test(path)) {
      hints.add(unity
        ? "Use MAIN's version-bound C# compilation for Unity scripts. Static checks do not verify Editor or Play Mode behavior."
        : "For a non-Unity .NET project, run dotnet build on the owning project or solution and dotnet test for affected behavior.");
      continue;
    }
    const arg = !isProjectBaselineSensitivePath(path) && !isProjectBaselineIgnoredPath(path) && validationPathArgument(path);
    const example = rule.file ? rule.file + (arg ? " " + arg : " with each workspace-relative source path") : rule.project;
    const hint = [example, rule.hint].filter(Boolean).join(". ");
    if (hint) hints.add(hint);
    if (hints.size >= 12) break;
  }
  return [...hints];
}
