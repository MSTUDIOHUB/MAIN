import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const moduleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath);
  const source = fs.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  moduleCache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")]) {
        if (!fs.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };
  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, runtimeRequire);
  moduleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  analyzeValidationCommand,
  checkedSourceFiles,
  commandContainsFiniteValidator,
  createValidationCommandSpec,
  commandContainsShellExecutable,
  evaluateValidationSpec,
  isAcceptanceCapableValidationSpec,
  validationPrimitiveClass,
} = loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib/validationContract.ts"));

test("Editor shell inspection identifies process listings and waits without reading arguments as commands", () => {
  for (const command of ["sleep 8", "cd Assets && /bin/sleep 15 && stat Tests.csproj", "echo starting; command sleep 20"]) {
    assert.equal(commandContainsShellExecutable(command, "sleep"), true, command);
  }
  for (const command of ["grep 'sleep 15' Editor.log", "printf 'done; sleep 8'", "unity command console get"]) {
    assert.equal(commandContainsShellExecutable(command, "sleep"), false, command);
  }
  assert.equal(commandContainsShellExecutable("ps aux | grep Unity", "ps"), true);
  assert.equal(commandContainsShellExecutable("grep 'ps aux' README.md", "ps"), false);
});

test("workspace package checks preserve the exact selector and reject setup, watches and empty selectors", () => {
  for (const [command, capability] of [
    ["pnpm -r typecheck", "typecheck"], ["pnpm --filter @org/renderer build", "build"],
    ["pnpm --recursive run lint", "lint"], ["pnpm -F web run test:ci", "test"],
    ["pnpm --filter=./packages/ui --fail-if-no-match run check", "check"],
  ]) {
    const spec = analyzeValidationCommand(command).spec;
    assert.equal(spec?.capability, capability, command);
    assert.equal(spec.command, command);
  }
  for (const command of ["pnpm install", "pnpm --filter build", "pnpm --filter web dev", "pnpm -r --if-present test",
    "pnpm -r run test --watch", "pnpm --filter web build | tail -1", "pnpm -r test || true"]) {
    assert.notEqual(analyzeValidationCommand(command).spec?.kind, "finite_command", command);
  }
});

test("validation command and receipt identity preserve quoted source bytes", () => {
  const command = "python3 -c 'if True:\n    assert \"a  b\" == \"a  b\"'";
  const spec = createValidationCommandSpec(command);
  assert.equal(spec?.command, command);
  assert.equal(analyzeValidationCommand(command).segments[0]?.command, command);
  assert.equal(evaluateValidationSpec(spec, [{ kind: "finite_command_result", command, completed: true, exitCode: 0 }]).acceptanceSatisfied, true);
  assert.equal(evaluateValidationSpec(spec, [{ kind: "finite_command_result", command: command.replace("    assert", " assert"), completed: true, exitCode: 0 }]).acceptanceSatisfied, false);
  assert.equal(analyzeValidationCommand("npm test\nnpm run build").rejectionReason, "non_fail_fast_connector");
  assert.equal(analyzeValidationCommand("echo 'npm test'").spec, null);
  assert.equal(analyzeValidationCommand("printf '%s' 'cargo build'").spec, null);
  assert.equal(analyzeValidationCommand('echo \'python3 -c "assert True"\'').spec, null);
});

test("finite command analysis proves every fail-fast shell segment", () => {
  const analysis = analyzeValidationCommand("cd frontend && CI=1 npm test && npm run build");
  assert.equal(analysis.rejectionReason, null);
  assert.equal(analysis.spec?.kind, "finite_command");
  assert.deepEqual(analysis.segments.map((segment) => segment.role), [
    "prelude",
    "validator",
    "validator",
  ]);
  assert.equal(isAcceptanceCapableValidationSpec(analysis.spec), true);

  const mixed = analyzeValidationCommand("npm test && node server.js");
  assert.equal(mixed.spec, null);
  assert.equal(mixed.rejectionReason, "mixed_service_and_acceptance");

  for (const command of [
    "npm test || true",
    "npm test; npm run build",
    "npm test | tee test.log",
    "npm test &",
  ]) {
    assert.equal(analyzeValidationCommand(command).spec, null, command);
  }

  const redirected = analyzeValidationCommand("npm test 2>&1");
  assert.equal(redirected.rejectionReason, null);
  assert.equal(redirected.spec?.kind, "finite_command");
  assert.equal(
    analyzeValidationCommand("npm test 2>&1 | head -50").rejectionReason,
    "pipeline_exit_status_ambiguous",
  );
  assert.equal(
    analyzeValidationCommand("npm test &>test.log").spec?.kind,
    "finite_command",
  );

  const directBuild = analyzeValidationCommand(
    "cd /tmp/workspace && npx vite build 2>&1",
  );
  assert.equal(directBuild.rejectionReason, null);
  assert.equal(directBuild.spec?.kind, "finite_command");
  assert.equal(directBuild.spec?.capability, "build");
  assert.deepEqual(directBuild.segments.map((segment) => segment.role), [
    "prelude",
    "validator",
  ]);

  for (const pythonCompile of [
    "python3 -m compileall -q .",
    "python3 -m py_compile snake.py test_snake.py",
  ]) {
    const compileAnalysis = analyzeValidationCommand(pythonCompile);
    assert.equal(compileAnalysis.rejectionReason, null, pythonCompile);
    assert.equal(compileAnalysis.spec?.kind, "finite_command", pythonCompile);
    assert.equal(compileAnalysis.spec?.capability, "check", pythonCompile);
  }
});

test("Unity batch acceptance uses the Editor test runner and lets tests finish", () => {
  const options = '-batchmode -projectPath "." -runTests -testPlatform PlayMode -testResults "playmode.xml"';
  for (const executable of ['Unity', '"/Applications/Unity Editor/Unity.app/Contents/MacOS/Unity"', '"C:\\Program Files\\Unity\\Editor\\Unity.exe"']) {
    const spec = analyzeValidationCommand(`${executable} ${options}`).spec;
    assert.equal(spec?.kind, "finite_command", executable);
    assert.equal(spec?.capability, "test");
  }
  for (const command of [
    "unity test --help",
    'unity test . --mode PlayMode --timeout 120 --allow-install',
    'unity test . --mode PlayMode -- -quit',
    `Unity ${options} -quit`,
    `Unity ${options} -executeMethod Project.Run`,
    "Unity -runTests -projectPath .",
    "Unity -batchmode -runTests",
    "echo 'Unity -batchmode -runTests -projectPath .'",
  ]) assert.equal(analyzeValidationCommand(command).spec, null, command);
  assert.equal(analyzeValidationCommand("unity test . --mode PlayMode --timeout 120 --format json").spec?.capability, "test");
});

test("Unity live PlayMode and compilation require a bounded and project-scoped invocation", () => {
  const compile = "unity recompile --project-path . --timeout 90 --format json --non-interactive";
  const test = "unity command test run --project-path . --caller plugin --skill unity-cli --mode playmode --filter BreakoutTests --async-tests --timeout 90 --format json --non-interactive";
  assert.equal(analyzeValidationCommand(compile).spec?.capability, "typecheck");
  assert.equal(analyzeValidationCommand(test).spec?.capability, "test");
  for (const command of [compile.replace("--project-path .", "--project-path ../other"), test.replace("--timeout 90", "--timeout 300"), test.replace("--async-tests", ""), "unity command test status", "unity test . --shard 1/3"]) {
    assert.equal(analyzeValidationCommand(command).spec, null, command);
  }
});

test("inline commands require decidable failure semantics and reject resident runtimes", () => {
  for (const command of [
    "node -e \"const value = 1; if (value !== 1) process.exit(1)\"",
    "python3 -c \"assert 1 == 1\"",
    "npx ts-node --eval \"if (1 !== 1) throw new Error('mismatch')\"",
  ]) {
    assert.equal(createValidationCommandSpec(command)?.kind, "finite_command", command);
  }

  for (const command of [
    "node -e \"console.log('looks good')\"",
    "node -e \"throw new Error('unconditional failure')\"",
    "node -e \"setInterval(() => {}, 1000)\"",
    "node -e \"require('node:http').createServer(() => {}).listen(3000)\"",
    "python3 -c \"while True: pass\"",
  ]) {
    assert.notEqual(createValidationCommandSpec(command)?.kind, "finite_command", command);
  }
});

test("service observation records readiness but cannot satisfy acceptance", () => {
  const spec = createValidationCommandSpec("npm run tauri dev", {
    cwd: ".",
    ownerKey: "terminal:tauri",
  });
  assert.equal(spec?.kind, "service_observation");
  assert.equal(validationPrimitiveClass(spec), "service_observation");
  assert.equal(isAcceptanceCapableValidationSpec(spec), false);

  const evaluation = evaluateValidationSpec(spec, [{
    kind: "service_observation_result",
    evidenceId: "pty-2",
    ownerKey: "terminal:tauri",
    status: "ready",
  }]);
  assert.equal(evaluation.status, "observed");
  assert.equal(evaluation.acceptanceSatisfied, false);
  assert.equal(evaluation.canSatisfyAcceptance, false);
});

test("browser and desktop validation consume structured action/assertion results", () => {
  const spec = {
    kind: "browser_interaction",
    acceptance: "required",
    actions: [{ id: "open", kind: "click", target: "#open-button" }],
    assertions: [{ kind: "visibility", target: "#save-dialog", afterActionId: "open" }],
    requireCausalAssertion: true,
  };
  assert.equal(validationPrimitiveClass(spec), "interaction");
  assert.equal(isAcceptanceCapableValidationSpec(spec), true);

  const nonCausal = evaluateValidationSpec(spec, [{
    kind: "browser_interaction_result",
    evidenceId: "browser-1",
    actions: [{ id: "open", kind: "click", target: "#open-button", succeeded: true }],
    assertions: [{
      kind: "visibility",
      target: "#save-dialog",
      afterActionId: "open",
      passed: true,
      causallyLinked: false,
    }],
  }]);
  assert.equal(nonCausal.acceptanceSatisfied, false);

  const causal = evaluateValidationSpec(spec, [{
    kind: "browser_interaction_result",
    evidenceId: "browser-2",
    actions: [{ id: "open", kind: "click", target: "#open-button", succeeded: true }],
    assertions: [{
      kind: "visibility",
      target: "#save-dialog",
      afterActionId: "open",
      passed: true,
      beforePassed: false,
      changedAfterAction: true,
      causallyLinked: true,
    }],
  }]);
  assert.equal(causal.status, "satisfied");
  assert.equal(causal.acceptanceSatisfied, true);
});

test("unknown interaction verbs and producer-free assertions cannot claim acceptance", () => {
  assert.equal(isAcceptanceCapableValidationSpec({
    kind: "browser_interaction",
    acceptance: "required",
    actions: [{ id: "magic", kind: "do_anything", target: "#save" }],
    assertions: [{ kind: "visibility", target: "#done", afterActionId: "magic" }],
    requireCausalAssertion: true,
  }), false);
  assert.equal(isAcceptanceCapableValidationSpec({
    kind: "browser_interaction",
    acceptance: "required",
    actions: [{ id: "save", kind: "click", target: "#save" }],
    assertions: [{ kind: "made_up_assertion", target: "#done", afterActionId: "save" }],
    requireCausalAssertion: true,
  }), false);
  const unboundAssertion = {
    kind: "assertion",
    acceptance: "required",
    target: "anything the model says",
    matcher: "runtime_result",
  };
  assert.equal(isAcceptanceCapableValidationSpec(unboundAssertion), false);
  assert.equal(evaluateValidationSpec(unboundAssertion, []).status, "invalid");
});

test("standalone assertions remain advisory even when matching evidence exists", () => {
  const assertion = {
    kind: "assertion",
    acceptance: "advisory",
    target: "artifact:dist/app.js",
    matcher: "exists",
    producer: "artifact_store",
  };
  const accepted = evaluateValidationSpec(assertion, [{
    kind: "assertion_result",
    evidenceId: "artifact-1",
    target: "artifact:dist/app.js",
    producer: "artifact_store",
    passed: true,
  }]);
  assert.equal(isAcceptanceCapableValidationSpec(assertion), false);
  assert.equal(accepted.status, "advisory");
  assert.equal(accepted.acceptanceSatisfied, false);
  assert.equal(accepted.canSatisfyAcceptance, false);

  const advisory = {
    kind: "advisory",
    acceptance: "advisory",
    note: "user reviews final visual polish",
    owner: "user",
  };
  assert.equal(validationPrimitiveClass(advisory), "assertion");
  assert.equal(isAcceptanceCapableValidationSpec(advisory), false);
  assert.equal(evaluateValidationSpec(advisory, []).status, "advisory");
});

test("an advisory diagnostic assertion stays non-accepting even when its text was observed", () => {
  const diagnosticObservation = {
    kind: "assertion",
    acceptance: "advisory",
    target: "runtime:debug.save-path-transition",
    matcher: "runtime_result",
    producer: "runtime_evidence_ledger",
  };
  const evaluation = evaluateValidationSpec(diagnosticObservation, [{
    kind: "assertion_result",
    evidenceId: "diagnostic-log-1",
    target: diagnosticObservation.target,
    producer: "runtime_evidence_ledger",
    passed: true,
  }]);

  assert.equal(isAcceptanceCapableValidationSpec(diagnosticObservation), false);
  assert.equal(evaluation.status, "advisory");
  assert.equal(evaluation.acceptanceSatisfied, false);
  assert.equal(evaluation.canSatisfyAcceptance, false);
});

test("a conditional Python exit is a local check without proof of project coverage", () => {
  for (const code of [
    'import sys; ok = data.count("(") == data.count(")"); sys.exit(0 if ok else 1)',
    'import sys\nsys.exit(2 if errors else 0)',
  ]) {
    const analysis = analyzeValidationCommand("python3 -c '" + code + "'");
    assert.equal(analysis.rejectionReason, "inline_check_unscoped");
    assert.equal(analysis.spec, null);
  }
  for (const code of ['import sys; sys.exit(0 if ok else 0)', 'print("assert False")',
    'import sys; print("sys.exit(0 if ok else 1)")', 'import sys; sys.exit(0 if True else 1)',
    'print("PASS") # assert x', 'import sys; sys.exit(0 if ok else 256)']) {
    assert.equal(analyzeValidationCommand("python3 -c '" + code + "'").rejectionReason,
      "inline_assertion_missing_failure_semantics", code);
  }
});

test("fail-fast literal status epilogues keep finite validation and source scoping intact", () => {
  for (const [command, capability] of [
    ["python3 -m py_compile app.py && echo OK", "check"],
    ['cargo check && echo "DONE"', "check"],
    ["npm test && printf 'ok\\n'", "test"],
    ["tsc --noEmit 2>&1", "typecheck"],
  ]) {
    const analysis = analyzeValidationCommand(command);
    assert.equal(analysis.rejectionReason, null, command);
    assert.equal(analysis.spec?.kind, "finite_command", command);
    assert.equal(analysis.spec?.capability, capability, command);
  }
  assert.deepEqual(
    checkedSourceFiles("python3 -m py_compile a.py b.py && echo OK", ".", "/workspace"),
    ["a.py", "b.py"],
  );
  for (const rejected of [
    "python3 -m py_compile a.py && echo x > out.txt",
    "python3 -m py_compile a.py && echo $STATUS",
    "echo 'npm test'",
    "npm test; echo OK",
    "npm test || echo OK",
    "cargo check 2>&1 | tail -20",
  ]) {
    assert.equal(analyzeValidationCommand(rejected).spec, null, rejected);
  }
  for (const command of [
    "cargo check 2>&1 | tail -20",
    "pnpm typecheck 2>&1 | tail -20",
    "tsc --noEmit 2>&1 | head -20",
    "python3 -m py_compile app.py && echo OK",
  ]) {
    assert.equal(commandContainsFiniteValidator(command), true, command);
  }
  for (const command of ["ls -la | head -20", "echo 'npm test'", "grep foo bar.txt | head -5"]) {
    assert.equal(commandContainsFiniteValidator(command), false, command);
  }
});

test("a conditional Node exit status is a decidable inline check, while printed or constant exits are not", () => {
  const accepted = [
    `node -e "const ok = data.length > 0; process.exit(ok ? 0 : 1)"`,
    `node -e "const ok = data.length > 0; process.exit(ok?0:1)" && pnpm --filter pkg typecheck`,
    `node -e "const ok = check(); process.exitCode = ok ? 0 : 1"`,
    `node -e "let bad = false; if (x !== y) bad = true; if (bad) process.exitCode = 1"`,
  ];
  for (const command of accepted) {
    const analysis = analyzeValidationCommand(command);
    assert.equal(analysis.rejectionReason, null, command);
    assert.equal(analysis.spec?.kind, "finite_command", command);
  }
  const rejected = [
    `node -e "process.exit(true ? 0 : 1)"`,
    `node -e "process.exit(ok ? 0 : 0)"`,
    `node -e "process.exit(ok ? 0 : 256)"`,
    `node -e "console.log('process.exit(ok ? 0 : 1)')"`,
  ];
  for (const command of rejected) {
    assert.equal(analyzeValidationCommand(command).rejectionReason, "inline_assertion_missing_failure_semantics", command);
  }
});
