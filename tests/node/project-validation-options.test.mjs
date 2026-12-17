import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { projectLanguageChecks, sourceValidationHints } = load("src/lib/projectValidationOptions.ts");
const { buildProjectBaselineContext } = load("src/lib/projectBaseline.ts");
const { analyzeValidationCommand, evaluateValidationSpec } = load("src/lib/validationContract.ts");

function baseline(files) {
  return buildProjectBaselineContext({
    workspace: "/fixture",
    io: {
      canonicalizeWorkspace: async workspace => workspace,
      async listDirectory({ path }) {
        const prefix = path ? path + "/" : "";
        const children = new Map();
        for (const file of files) {
          if (!file.startsWith(prefix)) continue;
          const [name, nested] = file.slice(prefix.length).split("/");
          children.set(name, { name, kind: nested ? "directory" : "file" });
        }
        return [...children.values()];
      },
      async readFile({ path }) {
        if (!files.includes(path)) throw Error("missing fixture");
        return "{}";
      },
    },
  });
}

test("each project command is finite and bound to its own manifest, including nested projects", async () => {
  for (const [manifest, source, command, capability] of [
    ["Cargo.toml", "src/lib.rs", "cargo check --workspace --all-targets", "check"],
    ["go.mod", "main.go", "go test ./...", "test"],
    ["pyproject.toml", "scripts/process.py", "python3 -m py_compile ./scripts/process.py", "check"],
    ["pytest.ini", "scripts/process.py", "python3 -m pytest -q", "test"],
    ["pom.xml", "src/App.java", "mvn test", "test"],
    ["build.gradle.kts", "src/App.kt", "gradle test --no-daemon", "test"],
    ["Package.swift", "Sources/Api.swift", "swift build --build-tests", "build"],
    ["pubspec.yaml", "lib/math.dart", "dart analyze .", "typecheck"],
    ["Api.csproj", "App.cs", "dotnet build ./Api.csproj --nologo", "build"],
    ["Api.fsproj", "App.fs", "dotnet build ./Api.fsproj --nologo", "build"],
    ["Backend.slnx", "App.vb", "dotnet build ./Backend.slnx --nologo", "build"],
    ["tsconfig.json", "src/index.ts", "tsc --noEmit --project ./tsconfig.json", "typecheck"],
    ["Gemfile", "lib/helper.rb", "ruby -c ./lib/helper.rb", "check"],
    ["composer.json", "lib/helper.php", "php -l ./lib/helper.php", "check"],
  ]) {
    const state = await baseline([manifest, source]);
    const option = projectLanguageChecks(state, [source, source]);
    assert.deepEqual(option, [{ command, manifestPath: manifest, capability,
      manifestVersion: state.anchors.find(a => a.path === manifest)?.contentHash }], manifest);
    const { spec } = analyzeValidationCommand(command);
    assert.equal(spec?.kind, "finite_command", command);
    assert.equal(spec?.capability, capability, command);
    assert.equal(evaluateValidationSpec(spec, []).acceptanceSatisfied, false);
    assert.equal(evaluateValidationSpec(spec, [{ kind: "finite_command_result", command, completed: true, exitCode: 1 }]).acceptanceSatisfied, false);
  }
  const state = await baseline(["Cargo.toml", "back end/Cargo.toml", "back end/src/lib.rs", "pyproject.toml"]);
  const checks = projectLanguageChecks(state, ["/fixture/back end/src/lib.rs", "module.py", "other.py"]);
  assert.deepEqual(checks.map(c => c.manifestPath), ["back end/Cargo.toml", "pyproject.toml"]);
  assert.equal(checks[0].command, 'cd "./back end" && cargo check --workspace --all-targets');
  assert.equal(checks[1].command, "python3 -m py_compile ./module.py ./other.py");
  const py = await baseline(["pytest.ini", "pyproject.toml"]);
  assert.equal(projectLanguageChecks(py, ["main.py"])[0].command, "python3 -m pytest -q");
  const win = { ...state, workspace: { ...state.workspace, canonicalPath: "C:/Fixture" } };
  assert.equal(projectLanguageChecks(win, ["c:\\fixture\\Back End\\Src\\main.rs"])[0].manifestPath, "back end/Cargo.toml");
  const wrapper = await baseline(["gradlew", "build.gradle"]);
  assert.equal(projectLanguageChecks(wrapper, ["App.java"])[0].command, "./gradlew test --no-daemon");
});

test("no automatic suggestions when a target lacks its own project entry or a command argument is unsafe", async () => {
  const state = await baseline(["package.json", "Cargo.toml", "pyproject.toml", "tsconfig.json"]);
  for (const inputs of [[], ["app.ts"], ["lib.rs", "app.ts"], ["lib.rs", "other.go"], ["foo.rs", "unknown.xyz"],
    ["../x.py"], ["/outside/x.py"], ["bad$(cmd).py"], ["trick;false.py"], ["node_modules/lib.rs"], ["lib.py\n"]]) {
    assert.deepEqual(projectLanguageChecks(state, inputs), [], inputs.join(","));
  }
  assert.deepEqual(projectLanguageChecks(await baseline(["A.csproj", "B.csproj"]), ["Code.cs"]), []);
  for (const marker of ["ProjectSettings/ProjectVersion.txt", "Packages/manifest.json", "Assets/Tools/Tools.asmdef"]) {
    assert.deepEqual(projectLanguageChecks(await baseline(["Main.csproj", marker]), ["Code.cs"]), [], marker);
  }
  assert.deepEqual(projectLanguageChecks(await baseline(["Game.csproj"]), ["Assets/Player.cs"]), []);
  assert.deepEqual(projectLanguageChecks({ ...state, anchors: state.anchors.map(a => ({ ...a, contentHash: "bad" })) }, ["main.rs"]), []);
  const multi = await baseline(["Cargo.toml", "nested/Cargo.toml"]);
  assert.deepEqual(projectLanguageChecks({ ...multi, anchors: multi.anchors.slice(0, 1) }, ["nested/src/main.rs"]), []);
  const cache = await baseline(["Library/modules/Cargo.toml", "Temp/test/pyproject.toml"]);
  assert.equal(cache.anchors.length, 0);
});

test("single file hints cover multiple languages without embedding shell metacharacters or claiming execution", () => {
  const hints = sourceValidationHints(["main.js", "script.ts", "app.rb", "check.php", "run.sh", "file.c", "lib.cpp", "one.py", "bad$(secret).py"]);
  for (const tool of ["node --check", "tsc --noEmit", "ruby -c", "php -l", "bash -n", "cc -fsyntax-only",
    "c++ -fsyntax-only", "py_compile"]) assert.ok(hints.some(hint => hint.includes(tool)), tool);
  assert.doesNotMatch(hints.join("\n"), /secret|\$\(/);
  assert.doesNotMatch(sourceValidationHints(["Assets/Player.cs"]).join("\n"), /dotnet build/);
  assert.doesNotMatch(sourceValidationHints(["Assets/Player.cs", "Game.cs"]).join("\n"), /dotnet build/);
  const many = sourceValidationHints([...Array.from({ length: 20 }, (_, i) => "a" + i + ".py"), "entry.js"]);
  assert.equal(many.length, 2);
  assert.match(many[1], /node --check/);
  assert.match(sourceValidationHints(["/path/to/file.sh"]).join("\n"), /bash -n/);
});

test("finite syntax check forms have a named input, no execution or watch flags, and fail-fast exits", () => {
  for (const command of ["node --check script.mjs", "node -c main.cjs", "tsc --noEmit", "tsc --noEmit ./hello.ts",
    "cc -fsyntax-only file.c", 'clang++ -fsyntax-only "./source file.cpp"', "gcc -fsyntax-only file.c",
    "php -l test.php", "ruby -c app.rb", "bash -n script.sh", "sh -n ./script", "zsh -n app.zsh",
    "dart analyze .", "swiftc -typecheck App.swift", "ruby -c a.rb && ruby -c b.rb"]) {
    assert.equal(analyzeValidationCommand(command).spec?.kind, "finite_command", command);
  }
  for (const command of ["node --check", "php -l", "ruby -c", "bash -n", "node script.mjs",
    "tsc --noEmit --help", "tsc --noEmit --watch", "dart analyze --help", "gcc -fsyntax-only -",
    "node --check --version", "bash -n -c 'false'", "php -l app.php || true", "ruby -c file.rb | head",
    'bash -n "$(do_something)"', "node --check ../script.js", "node --check app.js; echo done"]) {
    assert.notEqual(analyzeValidationCommand(command).spec?.kind, "finite_command", command);
  }
});
