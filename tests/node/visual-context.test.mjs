import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import ts from "typescript";

const workspaceRoot = process.cwd();
const sourcePath = path.join(workspaceRoot, "src/lib/visualContext.ts");
const source = fsSync.readFileSync(sourcePath, "utf8");
const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
  fileName: sourcePath,
}).outputText;
const module = { exports: {} };
const factory = new Function("exports", "module", "require", transpiled);
const nativeRequire = createRequire(sourcePath);
const runtimeRequire = (specifier) => {
  if (specifier === "./sha256") {
    const dependencyPath = path.join(workspaceRoot, "src/lib/sha256.ts");
    const dependencySource = fsSync.readFileSync(dependencyPath, "utf8");
    const dependencyTranspiled = ts.transpileModule(dependencySource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      fileName: dependencyPath,
    }).outputText;
    const dependencyModule = { exports: {} };
    const dependencyFactory = new Function("exports", "module", "require", dependencyTranspiled);
    dependencyFactory(dependencyModule.exports, dependencyModule, nativeRequire);
    return dependencyModule.exports;
  }
  return nativeRequire(specifier);
};
factory(module.exports, module, runtimeRequire);

const {
  appendVisualContextObservationContinuity,
  appendVisualObservationProtocol,
  buildProviderUnsupportedVisualContextNotice,
  countProviderOmittedVisualParts,
  countVisualContentParts,
  compactObservedVisualContextPayload,
  getVisualContextDeliveryObservation,
  latestVisualContextIsModelVisible,
  normalizeReservedVisualObservationProtocol,
  persistVisualContextDeliveryObservation,
  parseVisualContextRecognition,
  preserveVisualContextDeliveryObservationsInSystemPrompt,
  resolveMonotonicVisualContextStatus,
  resolveTurnVisualPayloadBinding,
  resolveVisualContextDeliveryState,
  resolveVisualContextDeliveryStateFromReceipt,
} = module.exports;

test("exact visual binding cannot fall back to an older Turn or accept a count surplus", () => {
  const owner = {
    sessionKey: "session-current",
    sessionEpoch: "epoch-current",
    turnId: "turn-current",
    runId: "run-current",
    attemptId: "attempt-current",
  };
  const messages = [
    {
      role: "user",
      runtimeTurnId: "turn-old",
      content: [{ type: "image_url", image_url: { url: "data:image/png;base64,old" } }],
    },
    {
      role: "user",
      runtimeTurnId: "turn-current",
      content: [
        { type: "image_url", image_url: { url: "data:image/png;base64,current" } },
        { type: "text", text: "inspect current" },
      ],
    },
  ];
  const binding = resolveTurnVisualPayloadBinding(messages, {
    owner,
    expectedImageParts: 1,
  });
  assert.ok(binding);

  const delivered = resolveVisualContextDeliveryStateFromReceipt({
    expectedImageParts: 1,
    expectedBinding: binding,
    receipt: {
      protocol: "openai_responses",
      requestAccepted: true,
      owner,
      expectedImageParts: 1,
      payloadDigest: binding.payloadDigest,
      logicalImageParts: 1,
      serializedImageParts: 1,
      omittedImageParts: 0,
    },
  });
  assert.equal(delivered.status, "delivered");

  const omittedBinding = resolveTurnVisualPayloadBinding([{
    role: "user",
    runtimeTurnId: owner.turnId,
    runtimeVisualImageParts: 1,
    runtimeVisualPayloadDigest: binding.payloadDigest,
    content: "[visual_context_omission]\nstatus: provider_unsupported\nimageCount: 1\n[/visual_context_omission]",
  }], { owner, expectedImageParts: 1 });
  assert.deepEqual(omittedBinding, binding);
  assert.equal(resolveVisualContextDeliveryStateFromReceipt({
    expectedImageParts: 1,
    expectedBinding: omittedBinding,
    receipt: {
      protocol: "openai_chat_completions",
      requestAccepted: true,
      owner,
      expectedImageParts: 1,
      payloadDigest: binding.payloadDigest,
      logicalImageParts: 1,
      serializedImageParts: 0,
      omittedImageParts: 1,
      omissionReason: "provider_unsupported",
    },
  }).status, "provider_unsupported");

  assert.equal(resolveVisualContextDeliveryStateFromReceipt({
    expectedImageParts: 1,
    expectedBinding: binding,
    receipt: {
      protocol: "openai_responses",
      requestAccepted: true,
      owner: { ...owner, turnId: "turn-old" },
      expectedImageParts: 1,
      payloadDigest: binding.payloadDigest,
      logicalImageParts: 1,
      serializedImageParts: 1,
      omittedImageParts: 0,
    },
  }).status, "not_delivered");
  assert.equal(resolveVisualContextDeliveryStateFromReceipt({
    expectedImageParts: 1,
    expectedBinding: binding,
    receipt: {
      protocol: "openai_responses",
      requestAccepted: true,
      owner,
      expectedImageParts: 1,
      payloadDigest: binding.payloadDigest,
      logicalImageParts: 2,
      serializedImageParts: 2,
      omittedImageParts: 0,
    },
  }).status, "not_delivered", "logical > expected is a different payload, not delivery proof");
  assert.equal(resolveVisualContextDeliveryStateFromReceipt({
    expectedImageParts: 1,
    expectedBinding: null,
    receipt: {
      protocol: "openai_responses",
      requestAccepted: true,
      logicalImageParts: 1,
      serializedImageParts: 1,
      omittedImageParts: 0,
    },
  }).status, "not_delivered", "production callers fail closed when no exact binding exists");
});

test("visual delivery is derived from the accepted wire receipt, not logical messages", () => {
  assert.deepEqual(resolveVisualContextDeliveryStateFromReceipt({
    expectedImageParts: 1,
    receipt: {
      protocol: "openai_responses",
      requestAccepted: true,
      logicalImageParts: 1,
      serializedImageParts: 1,
      omittedImageParts: 0,
    },
  }), {
    status: "delivered",
    expectedImageParts: 1,
    deliveredImageParts: 1,
    omittedImageParts: 0,
  });
  assert.equal(resolveVisualContextDeliveryStateFromReceipt({
    expectedImageParts: 1,
    receipt: {
      protocol: "openai_responses",
      requestAccepted: true,
      logicalImageParts: 1,
      serializedImageParts: 0,
      omittedImageParts: 1,
      omissionReason: "serialization_omitted_images",
    },
  }).status, "not_delivered");
  assert.equal(resolveVisualContextDeliveryStateFromReceipt({
    expectedImageParts: 1,
    receipt: {
      protocol: "gemini",
      requestAccepted: true,
      logicalImageParts: 0,
      serializedImageParts: 1,
      omittedImageParts: 1,
    },
  }).status, "not_delivered");
  assert.equal(resolveVisualContextDeliveryStateFromReceipt({
    expectedImageParts: 1,
  }).status, "not_delivered");
});

