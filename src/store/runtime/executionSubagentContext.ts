import type { AgentMessage } from "../../lib/agentMessages";
import type {
  RuntimeV2SubagentJob,
  RuntimeV2EvidenceReference,
  TurnAggregateV1,
} from "../../lib/runtime";
import { runtimeV2ParentEvidenceLabel } from "../../lib/runtime/subagentReport";
import type { RuntimeContextBudget } from "../../lib/runtimeContextBudget";
import type { ProjectBaselineContext } from "../../lib/projectBaseline";
import { isProjectBaselineForWorkspace } from "../../lib/workspaceAdmission";
import {
  RUNTIME_V2_CONTEXT_ANCHOR_PREFIX,
} from "./executionProviderAnchors";
import {
  buildRuntimeV2DecisionView,
} from "./executionProviderDecisionView";
import { materializedRuntimeV2SourceCoverage } from "./executionProviderSourceCoverage";
import type {
  RuntimeV2ProviderEffectFacts,
} from "./executionProviderEffectFacts";
import type { RuntimeV2MaterializedSourceCoverage } from "./executionTypes";

const DEFAULT_PARENT_CONTEXT_CAPSULE_CHARS = 20_000;

interface RuntimeV2ParentContextEntry {
  readonly id: string;
  readonly source: "workspace" | "plan" | "tool";
  readonly version?: string;
  readonly label: string;
  readonly target: string;
  readonly status: "succeeded";
  readonly content: string;
}

function normalizedPath(value: string): string {
  return value.trim()
    .replace(/^file:\/\//i, "")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/$/, "");
}

function pathsOverlap(left: string, right: string): boolean {
  const a = normalizedPath(left);
  const b = normalizedPath(right);
  if (!a || !b || a === "." || b === ".") return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function messageText(message: AgentMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function canonicalContextAnchors(
  messages: readonly AgentMessage[],
  hasProjectBaseline = false,
): RuntimeV2ParentContextEntry[] {
  return messages.flatMap((message) => {
    if (message.role !== "system") return [];
    const content = messageText(message);
    if (!content.startsWith(RUNTIME_V2_CONTEXT_ANCHOR_PREFIX)) return [];
    const firstLine = content.split(/\r?\n/, 1)[0] || "";
    const key = firstLine
      .slice(RUNTIME_V2_CONTEXT_ANCHOR_PREFIX.length)
      .replace(/\]$/, "")
      .trim();
    if (key !== "workspace-overview" && key !== "approved-work-plan") {
      return [];
    }
    // The child system prompt renders its admitted baseline separately. The
    // parent map is orientation, not exact source, so avoid copying it twice.
    if (key === "workspace-overview" && hasProjectBaseline) return [];
    return [{
      id: `context:${key}`,
      source: key === "workspace-overview" ? "workspace" : "plan",
      label: key,
      target: key === "workspace-overview"
        ? "workspace"
        : ".MAIN/workplan.json",
      status: "succeeded" as const,
      content,
    }];
  });
}

function canonicalSourceContext(input: {
  readonly messages: readonly AgentMessage[];
  readonly effectFacts?: RuntimeV2ProviderEffectFacts;
  readonly workspace: string;
  readonly allowedPaths: readonly string[];
}) {
  const currentDecision = buildRuntimeV2DecisionView(
    input.messages,
    input.effectFacts,
    // A child's assigned file can predate the parent's current focus.
    // Retain its verified windows before projecting the bounded capsule.
    { workspace: input.workspace, pendingTargetPaths: input.allowedPaths },
  );
  return materializedRuntimeV2SourceCoverage(
    currentDecision,
    input.workspace,
    input.effectFacts,
  ).flatMap((coverage) => {
    if (
      !input.allowedPaths.some((allowedPath) =>
        pathsOverlap(coverage.target, allowedPath)
      )
    ) {
      return [];
    }
    const entries = coverage.windows.map((window) => ({
      id:
        `source:${coverage.target}:${coverage.version}:${window.startLine}-${window.endLine}`,
      source: "tool" as const,
      label: "read_file",
      target: coverage.target,
      version: coverage.version,
      status: "succeeded" as const,
      content: [
        "READ_FILE_RESULT",
        `path: ${coverage.target}`,
        `contentVersion: ${coverage.version}`,
        `totalLines: ${coverage.totalLines}`,
        `returnedLines: ${window.startLine}-${window.endLine}`,
        `complete: ${coverage.complete && coverage.windows.length === 1}`,
        "---CONTENT START---",
        window.content,
        "---CONTENT END---",
      ].join("\n"),
    }));
    return [{ coverage, entries }];
  });
}

function parentContextCapacity(
  budget?: Pick<RuntimeContextBudget, "inputBudget">,
): number {
  const inputBudget = Math.max(
    0,
    Math.floor(Number(budget?.inputBudget) || 0),
  );
  return inputBudget > 0
    ? Math.max(
        DEFAULT_PARENT_CONTEXT_CAPSULE_CHARS,
        Math.floor(inputBudget * 2.5 * 0.35),
      )
    : DEFAULT_PARENT_CONTEXT_CAPSULE_CHARS;
}

function activeAuthority(aggregate: TurnAggregateV1, job: RuntimeV2SubagentJob): unknown {
  if (
    aggregate.workPlan?.status === "approved" &&
    aggregate.sealedWorkPlan
  ) {
    const plan = aggregate.sealedWorkPlan;
    const steps = job.proactiveKey
      ? plan.draft.steps.filter(step => step.targets.some(target => job.allowedPaths.some(path => pathsOverlap(target, path))))
      : plan.draft.steps;
    return {
      kind: "approved_work_plan",
      id: plan.id,
      revision: plan.revision,
      digest: plan.digest,
      objective: plan.draft.objective,
      steps,
      validations: job.proactiveKey
        ? plan.draft.validations.filter(validation => validation.required && (job.taskKind === "validate" ||
          validation.stepIndexes.some(index => steps.includes(plan.draft.steps[index]))))
        : plan.draft.validations,
    };
  }
  return null;
}

/**
 * Build a child handoff from the one canonical parent transcript and durable
 * receipts. Exact source windows are inherited only when they still belong to
 * the current decision boundary and overlap the child's declared read scope.
 * Entries are admitted whole; an oversized source is omitted for an explicit
 * child read instead of being silently truncated into misleading code.
 */
export function buildRuntimeV2SubagentContextCapsule(input: {
  readonly aggregate: TurnAggregateV1 | null;
  readonly job: RuntimeV2SubagentJob;
  readonly messages: readonly AgentMessage[];
  readonly effectFacts?: RuntimeV2ProviderEffectFacts;
  readonly workspace?: string;
  readonly projectBaselineContext?: ProjectBaselineContext | null;
  readonly contextBudget?: Pick<RuntimeContextBudget, "inputBudget">;
}): {
  context: string;
  inheritedEvidence: RuntimeV2EvidenceReference[];
  sourceTargets: string[];
  sourceVersions: ReadonlyMap<string, string>;
  sourceCoverage: readonly RuntimeV2MaterializedSourceCoverage[];
} {
  const aggregate = input.aggregate;
  if (!aggregate) return { context: "", inheritedEvidence: [], sourceTargets: [], sourceVersions: new Map(), sourceCoverage: [] };
  const allowedEvidence = aggregate.evidence.filter((evidence) =>
    input.job.allowedPaths.some((path) =>
      pathsOverlap(evidence.target, path)
    )
  );
  const sourceGroups = canonicalSourceContext({
    messages: input.messages, effectFacts: input.effectFacts,
    workspace: input.workspace || "", allowedPaths: input.job.allowedPaths,
  });
  const candidates = [
    ...canonicalContextAnchors(input.messages, isProjectBaselineForWorkspace(
      input.projectBaselineContext,
      input.workspace || "",
    )).filter(entry => !input.job.proactiveKey || entry.source !== "plan"),
    ...sourceGroups.flatMap(group => group.entries),
  ];
  const capsule = {
    userObjective: aggregate.objective.text,
    acceptanceCriteria:
      aggregate.objective.acceptanceCriteria.length === 1 &&
      aggregate.objective.acceptanceCriteria[0]!.trim() === aggregate.objective.text.trim()
        ? [{
            id: aggregate.objective.acceptanceCriterionIds?.[0] || "criterion-1",
            sameAsUserObjective: true,
          }]
        : aggregate.objective.acceptanceCriteria.map((text, index) => ({
            id:
              aggregate.objective.acceptanceCriterionIds?.[index] ||
              `criterion-${index + 1}`,
            text,
          })),
    lifecyclePhase: aggregate.phase,
    authority: activeAuthority(aggregate, input.job),
    parentEvidenceCatalog: allowedEvidence.slice(-32).map((evidence) => ({
      id: evidence.id,
      kind: evidence.kind,
      target: evidence.target,
      version: evidence.version,
    })),
    committedMutationTargets: [
      ...new Set(
        allowedEvidence
          .filter((evidence) => evidence.kind === "mutation")
          .map((evidence) => evidence.target),
      ),
    ],
    relevantParentContext: [] as RuntimeV2ParentContextEntry[],
    omittedParentContext: [] as string[],
  };
  const forChild = () => ({
    ...capsule,
    parentEvidenceCatalog: capsule.parentEvidenceCatalog.map(item =>
      ({ ...item, id: runtimeV2ParentEvidenceLabel(item.id) })),
  });
  const capacity = parentContextCapacity(input.contextBudget);
  for (const entry of candidates) {
    const next = {
      ...forChild(),
      relevantParentContext: [...capsule.relevantParentContext, entry],
    };
    if (JSON.stringify(next).length <= capacity) {
      capsule.relevantParentContext.push(entry);
    } else {
      capsule.omittedParentContext.push(entry.id);
    }
  }
  // Only windows that fit the child request can establish source visibility.
  // A catalog entry alone cannot supply a file body or a different version.
  const sources = capsule.relevantParentContext.filter(entry => entry.source === "tool" && entry.version);
  capsule.parentEvidenceCatalog = capsule.parentEvidenceCatalog.filter(item =>
    item.kind !== "source" || sources.some(source => source.target === item.target && source.version === item.version));
  const sourceVersions = new Map(sources.map(source => [source.target, source.version!]));
  const sourceCoverage = sourceGroups.flatMap(({ coverage, entries }) => {
    const windows = coverage.windows.filter((_, index) => sources.includes(entries[index]!));
    return windows.length ? [{ ...coverage, windows,
      complete: coverage.complete && windows.length === coverage.windows.length }] : [];
  });
  return {
    context: JSON.stringify(forChild(), null, 2),
    inheritedEvidence: capsule.parentEvidenceCatalog,
    sourceTargets: [...sourceVersions.keys()],
    sourceVersions,
    sourceCoverage,
  };
}
