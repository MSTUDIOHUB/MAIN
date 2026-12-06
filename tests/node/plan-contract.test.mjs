import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const workspaceRoot = process.cwd();
const cache = new Map();

function loadTs(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (cache.has(normalizedPath)) return cache.get(normalizedPath);
  const source = fs.readFileSync(normalizedPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: normalizedPath,
  }).outputText;
  const module = { exports: {} };
  cache.set(normalizedPath, module.exports);
  const localRequire = createRequire(normalizedPath);
  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      for (const candidate of [basePath, `${basePath}.ts`, path.join(basePath, "index.ts")]) {
        if (fs.existsSync(candidate) && candidate.endsWith(".ts")) return loadTs(candidate);
      }
    }
    return localRequire(specifier);
  };
  new Function("exports", "module", "require", transpiled)(module.exports, module, runtimeRequire);
  cache.set(normalizedPath, module.exports);
  return module.exports;
}

const {
  createDraftPlanCandidate,
  derivePlanTasksFromCandidate,
  hashPlanCandidate,
  renderPlanCandidateMarkdown,
  sealPlanCandidate,
  validateSealedPlanCandidate,
} = loadTs(path.join(workspaceRoot, "src/lib/planContract.ts"));
const { buildPlanApprovalIdentity } = loadTs(
  path.join(workspaceRoot, "src/lib/planApprovalIdentity.ts"),
);
const { preparePlanArtifactCommit, reducePlanArtifactCommit } = loadTs(
  path.join(workspaceRoot, "src/lib/planArtifactCommit.ts"),
);
const { sanitizeRestoredPlanArtifacts } = loadTs(
  path.join(workspaceRoot, "src/lib/planArtifactRestore.ts"),
);
const { sha256Hex } = loadTs(path.join(workspaceRoot, "src/lib/sha256.ts"));
const { validatePlanCoverageClosure } = loadTs(
  path.join(workspaceRoot, "src/lib/planCoverageContract.ts"),
);

const content = [
  "# Proposed Plan",
  "",
  "## Goal traceability",
  "- G1 -> E1 -> R1 -> C1 -> V1",
  "- G2 -> E2 -> R2 -> C2 -> V2",
  "",
  "## Diagnosis",
  "- [R1] The toolbar owns the duplicate filename surface, supported by E1.",
  "- [R2] The load-time input event schedules save, supported by E2.",
  "",
  "## Changes",
  "- [C1] Modify `src/toolbar.js` so the tab remains the sole filename owner.",
  "- [C2] Modify `src/main.js` so programmatic load does not schedule save.",
  "",
  "## Validation",
  "- [V1] Run `npm test -- toolbar` and require exit 0.",
  "- [V2] Run `npm test -- open-file` and require exit 0.",
].join("\n");

function commitPlanArtifact(input) {
  const prepared = preparePlanArtifactCommit(input.artifact);
  if (!prepared.accepted) return prepared;
  return reducePlanArtifactCommit({ state: input.state, commit: prepared.commit });
}

function candidateFixture() {
  const authoringContract = {
    version: 7,
    contractId: "plan-objective-1",
    objective: "1. Remove duplicate filename.\n2. Prevent save dialog after open.",
    facets: [
      { id: "G1", index: 1, text: "Remove duplicate filename." },
      { id: "G2", index: 2, text: "Prevent save dialog after open." },
    ],
    contextTargets: [],
    reusableEvidenceTargets: [],
    imageCount: 0,
    diagnosisRequired: true,
    criteria: [],
  };
  const bundle = {
    bundleId: "bundle-1",
    hash: "bundle-hash-1",
    turnId: "turn-1",
    objective: authoringContract.objective,
    constraints: [],
    facts: [
      { id: "E1", tool: "read_file", target: "src/toolbar.js", summary: "toolbar writes filename", hash: "e1" },
      { id: "E2", tool: "read_file", target: "src/main.js", summary: "input listener schedules save", hash: "e2" },
    ],
    changeTargets: ["src/toolbar.js", "src/main.js"],
    verificationTargets: [],
  };
  const draft = createDraftPlanCandidate({
    content,
    bundle,
    authoringContract,
    summary: ["Repair both MD Viewer outcomes."],
    findings: ["Two independent owners are involved."],
    diagnoses: [
      {
        text: "[R1] The toolbar owns the duplicate filename surface, supported by E1.",
        certainty: "inferred",
        evidenceRefs: ["E1"],
        chainRefs: ["E1"],
      },
      {
        text: "[R2] The load-time input event schedules save, supported by E2.",
        certainty: "inferred",
        evidenceRefs: ["E2"],
        chainRefs: ["E2"],
      },
    ],
    changes: [
      { text: "[C1] Modify src/toolbar.js", targetRef: "src/toolbar.js", evidenceRefs: ["E1"] },
      { text: "[C2] Modify src/main.js", targetRef: "src/main.js", evidenceRefs: ["E2"] },
    ],
    interfaces: [],
    tests: ["V1", "V2"],
    assumptions: [],
    blockingChoices: [],
  });
  return sealPlanCandidate({
    candidate: draft,
    content,
    runtimeTasks: [
      {
        id: "validation-1",
        text: "[V1] Run toolbar regression",
        status: "pending",
        executionKind: "validation",
        requirementRef: "G1",
        validation: [{
          kind: "finite_command",
          acceptance: "required",
          command: "npm test -- toolbar",
          capability: "test",
          segments: [{ command: "npm test -- toolbar", connector: "start", role: "validator", capability: "test" }],
        }],
      },
      {
        id: "validation-2",
        text: "[V2] Run open-file regression",
        status: "pending",
        executionKind: "validation",
        requirementRef: "G2",
        validation: [{
          kind: "finite_command",
          acceptance: "required",
          command: "npm test -- open-file",
          capability: "test",
          segments: [{ command: "npm test -- open-file", connector: "start", role: "validator", capability: "test" }],
        }],
      },
    ],
  });
}

test("a confirmed-change rationale cannot be closed by preserve-only dispositions", () => {
  const failures = validatePlanCoverageClosure({
    diagnosisRequired: false,
    evidence: [{ id: "E1", target: "src/main.ts" }],
    diagnoses: [],
    changes: [],
    decisions: [{
      id: "D1",
      disposition: "preserve",
      evidenceRefs: ["E1"],
      diagnosisRefs: [],
      goalRefs: ["G1"],
    }],
    validations: [],
    coverageObligations: [{
      id: "Q1",
      kind: "confirmed_change_rationale",
      relationKey: "runtime-confirmed-change",
      evidenceRefs: ["E1"],
      targetRefs: ["src/main.ts"],
    }],
  });
  assert.ok(failures.includes("candidate_coverage_change_missing:Q1"), failures.join(","));
});

