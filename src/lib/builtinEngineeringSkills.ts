import type { SkillCatalogEntry } from "./agentSkills";

export type BuiltinEngineeringSkillId =
  | "systematic-debugging"
  | "test-driven-development"
  | "receiving-code-review";

export type BuiltinEngineeringSkillMode = "auto" | "manual" | "disabled";

export type BuiltinEngineeringSkillModes = Record<
  BuiltinEngineeringSkillId,
  BuiltinEngineeringSkillMode
>;

export interface BuiltinEngineeringSkillSpec {
  readonly skillId: BuiltinEngineeringSkillId;
  readonly id: string;
  readonly name: BuiltinEngineeringSkillId;
  readonly description: string;
  readonly triggers: readonly string[];
  readonly content: string;
}

export const BUILTIN_ENGINEERING_SKILL_IDS: readonly BuiltinEngineeringSkillId[] = [
  "systematic-debugging",
  "test-driven-development",
  "receiving-code-review",
] as const;

const BUILTIN_ENGINEERING_SKILL_SPECS: readonly BuiltinEngineeringSkillSpec[] = [
  {
    skillId: "systematic-debugging",
    id: "builtin:engineering:systematic-debugging",
    name: "systematic-debugging",
    description:
      "系统化根因排障（Systematic Debugging）：修复任何 Bug、测试失败或异常行为前，强制先复现与定位根因、验证假设、实施最小纵深修复，连续修复失败 3 次时熔断重审架构。",
    triggers: [
      "debug",
      "debugging",
      "bug",
      "bugfix",
      "error",
      "crash",
      "flaky",
      "root-cause",
      "调试",
      "排障",
      "排查",
      "报错",
      "根因",
      "复现",
      "崩溃",
    ],
    content: `---
name: systematic-debugging
description: Four-phase root-cause debugging workflow before proposing or applying any fix
---

# Systematic Debugging

**Core principle:** Always establish the root cause with observed evidence before proposing or writing a fix. Symptom-level patches are failure.

## Phase 1: Reproduce & Gather Evidence (Before Editing)
1. **Read errors and failures completely**: inspect exact error messages, stack traces, exit codes, and failing assertions via \`read_file\` or \`run_command\`; do not skim or guess.
2. **Reproduce reliably**: run the smallest command or test that reproduces the failure consistently. If it is intermittent, record exact conditions instead of guessing.
3. **Inspect recent boundaries**: check \`git_status\`, \`git_diff\`, and surrounding call sites with \`grep_search\` / \`read_file\` to see what changed or crossed a boundary.

## Phase 2: Root-Cause Tracing
1. **Trace backward along the call chain**: start at the failing symptom, inspect where the bad value or invalid state originated, and keep tracing upstream until you reach the source. Fix at the origin, not only at the symptom.
2. **Async & flaky failures**: replace arbitrary sleeps with condition-based waiting (polling observable state/events with bounded timeout and clear failure diagnostics).
3. **Compare working vs. broken**: contrast a working code path or test case against the failing one to isolate every differing assumption.

## Phase 3: Single Hypothesis, Defense-in-Depth & Verification
1. **Form one explicit hypothesis**: state what is broken and why before editing. Do not bundle unrelated speculative changes.
2. **Minimal fix + defense-in-depth**: fix the root cause with the smallest clean change, and add boundary validation where invalid data could otherwise silently propagate.
3. **Fresh verification**: run the exact reproduction and affected test suite via \`run_command\`; confirm exit code and output prove the root cause is resolved.

## Phase 4: 3-Strike Circuit Breaker
- If **3 consecutive fix attempts** fail to eliminate the issue, **STOP patching symptoms**.
- Re-read the architecture, invariants, and upstream caller contracts; either escalate with clear evidence or switch to a verified structural fix.
`,
  },
  {
    skillId: "test-driven-development",
    id: "builtin:engineering:test-driven-development",
    name: "test-driven-development",
    description:
      "TDD（测试驱动开发 / Test-Driven Development）：编写新功能、修 Bug 或重构时遵循 RED-GREEN-REFACTOR，先写失败测试并观察其因正确原因失败，再写最小实现通过并清理测试反模式。",
    triggers: [
      "tdd",
      "test",
      "testing",
      "unittest",
      "regression",
      "red-green-refactor",
      "测试驱动",
      "单元测试",
      "回归测试",
      "红绿重构",
    ],
    content: `---
name: test-driven-development
description: RED-GREEN-REFACTOR discipline and test-quality guardrails for features, bugfixes, and refactors
---

# Test-Driven Development (TDD)

**Iron law:** Do not write production behavior code without first having a failing test that proves the requirement or bug—unless the change is purely configuration, generated assets, or an explicitly throwaway prototype.

## The RED-GREEN-REFACTOR Cycle
1. **RED — Write one minimal failing test**:
   - Cover one concrete, observable behavior (clear name, real inputs, exact assertions).
   - Run the test via \`run_command\` and **observe it fail** for the expected missing behavior (not a syntax error or missing import). If it already passes, the test is not testing the new behavior.
2. **GREEN — Write minimal passing code**:
   - Implement the simplest production change needed to make that test pass without speculative abstractions.
   - Re-run the targeted test and adjacent regression suite via \`run_command\` to confirm green output.
3. **REFACTOR — Clean up safely**:
   - Remove duplication, tighten naming, and keep helpers focused while keeping all tests green after every refactor step.

## Test Quality Rules (Avoid Testing Anti-Patterns)
- **Test real behavior, not mock internals**: never assert solely on mock call counts or test-only hooks while leaving production logic unverified.
- **Keep production code clean**: never add test-only branches or backdoors into production modules just to satisfy a test.
- **Deterministic & self-contained**: avoid wall-clock races, shared mutable globals across cases, or weak assertions that still pass when implementation is broken.
`,
  },
  {
    skillId: "receiving-code-review",
    id: "builtin:engineering:receiving-code-review",
    name: "receiving-code-review",
    description:
      "审查意见技术核验（Receiving Code Review）：处理用户或 Review 子智能体反馈时，禁止盲目认同或照单全收，先对照实际代码与测试逐条核验，确认缺陷再修复，误报附证据驳回（falsified）。",
    triggers: [
      "review",
      "code-review",
      "feedback",
      "pr",
      "diff",
      "finding",
      "审查",
      "代码审查",
      "评审",
      "反馈",
      "驳回",
    ],
    content: `---
name: receiving-code-review
description: Technical, evidence-first verification workflow for handling review findings and user code-review feedback
---

# Receiving Code Review

**Core principle:** Technical correctness over performative agreement. Verify every finding against current source files and tests before editing anything.

## 6-Step Verification Loop
1. **Read completely**: review every finding and cited file/symbol without reacting or assuming the reviewer is automatically right or wrong.
2. **Restate the exact claim**: identify what invariant, requirement, or failure mode the feedback claims is violated.
3. **Verify against codebase reality**: inspect the actual current files and tests using \`read_file\`, \`grep_search\`, or \`run_command\`. Never rely on memory or the reviewer's summary alone.
4. **Evaluate technical soundness**: check whether the suggestion fits this codebase's existing architecture, scope boundaries, and invariants—or whether it would introduce unnecessary complexity or break an existing contract.
5. **Respond with facts, never sycophancy**:
   - Forbidden: empty praise such as "You're absolutely right!" followed by blind edits.
   - If a finding is a **false positive**, refute it with exact file paths, symbol names, or passing test evidence. When settling a Runtime v2 review child finding via \`resolve_review_finding\`, cite that source/validation evidence and mark \`falsified\`.
   - If feedback is ambiguous, ask for clarification instead of guessing.
6. **Implement confirmed fixes one by one**: apply each verified fix minimally within authorized scope, verify with fresh tests/builds, and settle confirmed findings as \`repaired\` with post-fix evidence.
`,
  },
];

function stableSkillHash(content: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isBuiltinEngineeringSkillMode(
  value: unknown,
): value is BuiltinEngineeringSkillMode {
  return value === "auto" || value === "manual" || value === "disabled";
}

export function normalizeBuiltinEngineeringSkillModes(
  value: unknown,
): BuiltinEngineeringSkillModes {
  const result: BuiltinEngineeringSkillModes = {
    "systematic-debugging": "manual",
    "test-driven-development": "manual",
    "receiving-code-review": "manual",
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return result;
  }
  const record = value as Record<string, unknown>;
  for (const id of BUILTIN_ENGINEERING_SKILL_IDS) {
    if (isBuiltinEngineeringSkillMode(record[id])) {
      result[id] = record[id];
    }
  }
  return result;
}

export function listBuiltinEngineeringSkillSpecs(): readonly BuiltinEngineeringSkillSpec[] {
  return BUILTIN_ENGINEERING_SKILL_SPECS;
}

export function getBuiltinEngineeringSkills(modes: unknown): SkillCatalogEntry[] {
  const normalized = normalizeBuiltinEngineeringSkillModes(modes);
  const entries: SkillCatalogEntry[] = [];
  for (const spec of BUILTIN_ENGINEERING_SKILL_SPECS) {
    const mode = normalized[spec.skillId];
    if (mode === "disabled") continue;
    entries.push(
      Object.freeze({
        id: spec.id,
        name: spec.name,
        description: spec.description,
        source: "panel" as const,
        isBuiltIn: true,
        content: spec.content,
        entryPath: null,
        basePath: null,
        triggers: Object.freeze([...spec.triggers]),
        version: stableSkillHash(spec.content),
        allowImplicitInvocation: mode === "auto",
        supportingFiles: Object.freeze([]),
      }),
    );
  }
  return entries;
}
