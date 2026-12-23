import type { RuntimeV2Command } from "../../lib/runtime-v2";
import { aggregateForCurrentTurn } from "./executionAggregate";
import type { RuntimeV2PlanToolAuthorizationResult } from "./executionPlanAuthorization";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { resolveApprovedRuntimeV2WorkPlanFromAggregate } from "./workPlanAdapter";

export function runtimeV2DesktopControlRequested(input: RuntimeV2ExecutionPortsInput): boolean {
  const aggregate = aggregateForCurrentTurn(input);
  if (!aggregate || aggregate.turn.sessionKey !== input.context.runSessionKey ||
    (input.context.runSessionEpoch && aggregate.turn.sessionEpoch !== input.context.runSessionEpoch)) return false;
  return aggregate.objective.desktopValidationRequested === true ||
    resolveApprovedRuntimeV2WorkPlanFromAggregate(aggregate)?.plan.draft.validations.some(check => check.kind === "desktop") === true;
}

function boundedDesktopLines(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  return lines.length <= 24 && lines.every(line => line.length <= 4_500) ? lines : [];
}

function hasDesktopValidationChecks(value: unknown): boolean {
  const checks = boundedDesktopLines(value);
  return checks.length > 0 && checks.every(line => {
    const check = /^(text|not_text|window|not_window|role|not_role|dialog)\s*:\s*(\S[\s\S]*)$/i.exec(line);
    return !!check && check[2].length <= 500 && (check[1].toLowerCase() !== "dialog" ||
      /^(?:visible|present|open|true|yes|hidden|absent|closed|false|no|显示|存在|打开|隐藏|不存在|关闭)$/i.test(check[2]));
  });
}

function hasDesktopValidationInteraction(value: unknown): boolean {
  let interactive = false;
  const valid = boundedDesktopLines(value).every(line => {
    if (/^(activate|inspect)$/i.test(line)) return true;
    const action = /^(click|right_click|press|fill|choose_file|wait|wait_for)\s*:\s*([\s\S]*)$/i.exec(line);
    if (!action) return false;
    const kind = action[1].toLowerCase();
    const argument = action[2];
    if (kind === "wait") return Number.isFinite(Number(argument)) && Number(argument) >= 0;
    if (!argument) return false;
    if (kind === "wait_for") return argument.length <= 500;
    interactive = true;
    if (kind === "fill") {
      const separator = argument.indexOf("=>");
      const target = argument.slice(0, separator).trim();
      return separator > 0 && target.length > 0 && target.length <= 500 && argument.slice(separator + 2).trim().length <= 4_000;
    }
    return argument.length <= (kind === "choose_file" ? 2_000 : 500);
  });
  return valid && interactive;
}

export function desktopControlPreapprovalRejection(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command?: RuntimeV2Command;
  readonly args: Readonly<Record<string, unknown>>;
}): RuntimeV2PlanToolAuthorizationResult | null {
  if (!runtimeV2DesktopControlRequested(input.ports)) return {
    allowed: false,
    reason: "Desktop control requires an explicit current-user request or an approved desktop validation. Use the project's native validation tools for in-app behavior.",
    failureKind: "not_authorized", reasonCode: "desktop_validation_not_requested",
  };
  if (input.command?.kind === "execute_validation" && !hasDesktopValidationChecks(input.args.checks)) return {
    allowed: false,
    reason: "Desktop validation requires a valid checks assertion for an observable post-action result before requesting approval.",
    failureKind: "not_authorized", reasonCode: "desktop_validation_assertion_required",
  };
  if (input.command?.kind === "execute_validation" && !hasDesktopValidationInteraction(input.args.actions)) return {
    allowed: false,
    reason: "Desktop validation requires valid actions with at least one click, key press, fill, or file selection before requesting approval.",
    failureKind: "not_authorized", reasonCode: "desktop_validation_interaction_required",
  };
  return null;
}
