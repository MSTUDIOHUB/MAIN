import { readWorkspaceImage } from "../../lib/ipc";
import { inspectImagePixels, type ImageVersion } from "../../lib/imageInspection";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import { sha256BytesHex } from "../../lib/sha256";
import { currentRuntimeV2ArtifactDelivery } from "../../lib/runtime/skillArtifactEscape";
import { nativeImageExports } from "../../lib/runtime/imageDelivery";
import { normalizeRuntimeV2FileIdentity } from "../../lib/runtime/fileIdentity";
import type { RuntimeV2Command, RuntimeV2ExecutionValidationAuthority } from "../../lib/runtime/contracts";
import { INSPECT_IMAGES, MAX_REVIEW_IMAGES, MAX_IMAGE_FINDINGS_LENGTH, MAX_IMAGE_PATH_LENGTH, type ImageReviewReceipt } from "../../lib/runtime/imageAcceptance";
import { isSupportedValidationImageDataUrl, normalizeWorkspaceImageRelativePath, validationImageDigest } from "../../lib/validationVisual";
import { aggregateForCurrentTurn } from "./executionAggregate";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { captureImageInspection, runtimeV2ValidationVisualMessage } from "./executionValidationVisual";

function unavailable(message: string) {
  return { type: "image.unavailable" as const, error: message };
}

function reviewImages(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command,
    review: unknown, files: ImageVersion[], urls: string[]) {
  const capture = ports.live.validationVisualCapture;
  const inspection = capture?.inspection;
  const state = aggregateForCurrentTurn(ports);
  const authority = command.payload.validationAuthority as RuntimeV2ExecutionValidationAuthority | undefined;
  const criteria = authority?.checkedCriterionIds?.map(id => state?.objective.acceptanceCriterionIds?.indexOf(id) ?? -1);
  if (!state || !authority || authority.kind !== "direct_execute" || !criteria?.length ||
      !criteria.every(index => state.objective.acceptanceEvidenceRequirements?.[index] === "image")) {
    return unavailable("Link review only to the image criterion_ids actually checked. Omit review for an observation.");
  }
  const decision = [...state.events].reverse().find(event => event.type === "provider.responded");
  if (!capture || !inspection?.deliveredBy || ports.live.validationVisualImageRejected ||
      !decision || decision.idempotencyKey !== inspection.deliveredBy ||
      !isSameCanonicalRunIdentity(decision.run, command.run) ||
      !decision.result.toolCalls.some(call => call.name === INSPECT_IMAGES && call.id === command.payload.toolCallId) ||
      !runtimeV2ValidationVisualMessage(state, command.run, capture) ||
      files.length !== inspection.files.length || !files.every(({ path, digest }, i) =>
        path === inspection.files[i].path && digest === inspection.files[i].digest)) {
    return unavailable("No matching current image set was delivered to this decision. Inspect the latest files together without review. If images are unsupported, report the visual check as unverified.");
  }
  const result = review as { verdict?: unknown; findings?: unknown } | null;
  if (!result || (result.verdict !== "pass" && result.verdict !== "fail") || typeof result.findings !== "string" ||
      !result.findings.trim() || result.findings.length > MAX_IMAGE_FINDINGS_LENGTH) {
    return unavailable("Supply review.verdict (pass or fail) and review.findings describing the visible evidence.");
  }
  const { measurements } = inspection;
  let reviewed: ImageReviewReceipt["files"] = files;
  const requirement = state.objective.completionRequirement;
  const outputs = requirement?.kind === "requested_operation" && requirement.channel === "artifact"
    ? currentRuntimeV2ArtifactDelivery(state).files : nativeImageExports(state);
  if (outputs) {
    // The preview digest hashes Base64. Bind the verdict to the original file
    // bytes returned by the same native read, without reopening the path.
    reviewed = files.map((file, index) => {
      const path = normalizeRuntimeV2FileIdentity(file.path, state.turn.workspaceKey);
      if (!path || !outputs.has(path)) return file;
      const url = urls[index]!;
      const binary = atob(url.slice(url.indexOf(",") + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
      return { ...file, fileVersion: "sha256-" + sha256BytesHex(bytes) };
    });
    if (!reviewed.some(file => file.fileVersion) || reviewed.some(file => file.fileVersion &&
        outputs.get(normalizeRuntimeV2FileIdentity(file.path, state.turn.workspaceKey) ?? "")?.version !== file.fileVersion)) {
      return unavailable("Review the current delivered image. If its bytes changed, regenerate the output and inspect it again.");
    }
  }
  const proof: ImageReviewReceipt = {
    inspectionKey: capture.command.idempotencyKey, providerKey: inspection.deliveredBy,
    files: reviewed, findings: result.findings.trim(),
  };
  return {
    type: "image.review" as const, passed: result.verdict === "pass",
    proof, message: proof.findings, pairs: measurements.pairs,
  };
}

/** Read only through the native workspace boundary, including on confirmation.
 * The provider supplies a judgment, never the pixels, metrics or proof of delivery. */
export async function executeImageInspection(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command,
    args: Readonly<Record<string, unknown>>, signal: AbortSignal) {
  const workspace = ports.context.runWorkspace;
  if (!workspace || !Array.isArray(args.paths) || !args.paths.length || args.paths.length > MAX_REVIEW_IMAGES) {
    return unavailable(`Supply 1–${MAX_REVIEW_IMAGES} workspace image paths.`);
  }
  const paths = new Set<string>();
  for (const input of args.paths) {
    const path = typeof input === "string" && input.length <= MAX_IMAGE_PATH_LENGTH && normalizeWorkspaceImageRelativePath(input, workspace);
    if (!path || paths.has(path)) return unavailable("Use distinct workspace paths to PNG, JPEG or WebP files.");
    paths.add(path);
  }
  const files: ImageVersion[] = [], urls: string[] = [];
  let total = 0;
  try {
    for (const path of paths) {
      signal.throwIfAborted();
      const url = await readWorkspaceImage(path, workspace);
      signal.throwIfAborted();
      if (!isSupportedValidationImageDataUrl(url) || (total += url.length) > 16_000_000) {
        return unavailable("Unsupported or oversized image set. Inspect fewer or smaller files together.");
      }
      files.push({ path, digest: validationImageDigest(url) });
      urls.push(url);
    }
    if (command.kind === "execute_validation") return reviewImages(ports, command, args.review, files, urls);
    const { measurements, preview } = await inspectImagePixels(urls, signal);
    await captureImageInspection(ports, command, { files, measurements }, preview, signal);
    ports.live.inspectedImageInputs = {
      run: command.run, sources: new Map(files.map(({ path }, i) => [path, urls[i]])),
    };
    return { type: "image.inspection" as const, files: files.map(item => item.path), ...measurements,
      note: "Numbers follow path order. Bounds are [x,y,width,height]. IoU measures overlap of aligned nontransparent masks, ignoring color. Null means no usable mask. Judge against the user’s requirements using the actual images, including any requested differences or consistency." };
  } catch (error) {
    signal.throwIfAborted();
    return unavailable(`Image inspection unavailable. ${String(error).slice(0, 320)}`);
  }
}
