import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const PNG_A = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l44AAAAASUVORK5CYII=";
const PNG_B = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const THUMB_A = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/thumbA";
const THUMB_B = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/thumbB";

test("validation visual registry projects multiple browser/desktop screenshots without accumulating model context or leaking full PNG into persistence", async () => {
  const workspace = "/tmp/main-validation-visual-project";
  const diskImages = {
    ".MAIN/browser-validation/browser-1.png": PNG_A,
    ".MAIN/browser-validation/browser-2.png": PNG_B,
  };
  let thumbCounter = 0;
  const load = createTsModuleLoader({
    "../../utils/imageUtils": {
      createPersistedImageThumbnail: async () => (++thumbCounter === 1 ? THUMB_A : THUMB_B),
      MAX_PERSISTED_IMAGE_THUMBNAIL_CHARS: 24_000,
      getRegisteredPersistedImageThumbnail: () => undefined,
    },
    "@tauri-apps/api/core": {
      invoke: async (name, args) => {
        if (name === "read_workspace_image") {
          assert.equal(args.workspace, workspace);
          return diskImages[args.path];
        }
        return {};
      },
    },
  });

  const runtime = load("src/lib/runtime-v2/index.ts");
  const live = load("src/store/runtimeV2/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const {
    captureRuntimeV2ValidationVisual,
    runtimeV2TurnVisualAttachments,
    runtimeV2ValidationVisualMessage,
  } = load("src/store/runtimeV2/executionValidationVisual.ts");
  const { createRuntimeV2ProjectionPort } = load("src/store/runtimeV2/projectionPort.ts");
  const {
    extractValidationVisualFromBlock,
    extractValidationVisualModelObservation,
    sanitizeValidationVisualForPersist,
    sanitizeValidationVisualImageForPersist,
    decodeImageDataUrlToAssetBytes,
  } = load("src/lib/validationVisual.ts");
  const { pinCanvasAnswer, pinnedAnswerIds, canvasAnswerMarkdown } = load("src/lib/canvasAnswer.ts");
  const { createCanvasBoard } = load("src/lib/canvasBoard.ts");
  const { buildTurnProcessArchiveModel } = load("src/lib/turnProcessArchive.ts");

  const run = { sessionKey: "s1", sessionEpoch: "e1", turnId: "t1", runId: "r1", parentRunId: null, attemptId: "a1" };
  let presentation = {
    harnessRunMarker: { ...run, status: "running" },
    taskFlow: [{ id: 1, type: "user", content: "Fix checkout button layout", turnId: run.turnId }],
    conversationTurns: [{ id: run.turnId, blockIds: [1] }],
  };
  let taskId = 1;
  const projection = createRuntimeV2ProjectionPort({
    get: () => presentation,
    set: (update) => { presentation = { ...presentation, ...update(presentation) }; },
    nextTaskId: () => ++taskId,
    language: "zh",
    logStoreEvent: () => {},
    getValidationVisualAttachments: (aggregate) => runtimeV2TurnVisualAttachments(aggregate, run, live, "zh"),
  });

  const ports = {
    context: {
      turnId: run.turnId,
      runWorkspace: workspace,
      runSessionKey: run.sessionKey,
      phaseLanguage: "zh",
      runtimeRunIntent: "execute",
    },
    get: () => ({}),
    live,
    now: () => 1_700_000_000_000,
    nextId: (scope) => `${scope}-1`,
    logStoreEvent: () => {},
  };

  let aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "turn.admitted",
    sequence: 0,
    eventId: "e0",
    at: 1,
    turn: { workspaceKey: workspace, sessionKey: "s1", sessionEpoch: "e1", clientSubmissionId: "sub1", turnId: "t1" },
    strategy: "execute",
    objective: "Fix checkout button layout",
    acceptanceCriteria: [],
    constraints: [],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "run.started",
    sequence: 1,
    eventId: "e1",
    at: 2,
    run,
    phase: "validating",
  });

  // First validation (failed)
  const cmd1 = { run, kind: "execute_validation", phase: "validating", idempotencyKey: "eval-1", payload: { toolName: "browser_evaluate", arguments: { url: "http://127.0.0.1:4173/checkout" } } };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled",
    sequence: 2,
    eventId: "e2",
    at: 3,
    run,
    command: cmd1,
  });
  await projection.publish({ aggregate, audience: "timeline", projection: { markdown: "validate 1", dedupeKey: "tl-1" } });

  const captured1 = await captureRuntimeV2ValidationVisual(
    ports,
    cmd1,
    "browser_evaluate",
    {
      ok: false,
      status: 200,
      title: "Checkout",
      finalUrl: "http://127.0.0.1:4173/checkout",
      screenshotPath: ".MAIN/browser-validation/browser-1.png",
      failureSummary: "Checkout button overlaps footer",
      failureReasons: ["button_clipped"],
      assertions: [{ kind: "visible", passed: false, detail: "#checkout-btn clipped" }],
      consoleErrors: ["ResizeObserver loop error"],
      pageErrors: [],
      failedRequests: [],
      durationMs: 840,
    },
    new AbortController().signal,
    { url: "http://127.0.0.1:4173/checkout" },
  );
  assert.equal(captured1, true);
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "validation.completed",
    sequence: 3,
    eventId: "e3",
    at: 4,
    run,
    idempotencyKey: "eval-1",
    passed: false,
    evidence: [{ id: "ev1", kind: "validation", target: "browser", version: "v1" }],
  });
  await projection.publish({ aggregate, audience: "capsule_live", projection: { markdown: "failed 1", dedupeKey: "cap-1" } });

  // Second validation (passed) overwrites live visual slot for model context, while UI retains both frames!
  const cmd2 = { run, kind: "execute_validation", phase: "validating", idempotencyKey: "eval-2", payload: { toolName: "browser_evaluate", arguments: { url: "http://127.0.0.1:4173/checkout" } } };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled",
    sequence: 4,
    eventId: "e4",
    at: 5,
    run,
    command: cmd2,
  });
  await projection.publish({ aggregate, audience: "timeline", projection: { markdown: "validate 2", dedupeKey: "tl-2" } });

  const captured2 = await captureRuntimeV2ValidationVisual(
    ports,
    cmd2,
    "browser_evaluate",
    {
      ok: true,
      status: 200,
      title: "Checkout",
      finalUrl: "http://127.0.0.1:4173/checkout",
      screenshotPath: ".MAIN/browser-validation/browser-2.png",
      assertions: [{ kind: "visible", passed: true, detail: "#checkout-btn visible" }],
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      durationMs: 620,
    },
    new AbortController().signal,
    { url: "http://127.0.0.1:4173/checkout" },
  );
  assert.equal(captured2, true);
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "validation.completed",
    sequence: 5,
    eventId: "e5",
    at: 6,
    run,
    idempotencyKey: "eval-2",
    passed: true,
    evidence: [{ id: "ev2", kind: "validation", target: "browser", version: "v2" }],
  });
  await projection.publish({ aggregate, audience: "capsule_live", projection: { markdown: "passed 2", dedupeKey: "cap-2" } });

  // Model visual message contains ONLY the latest single frame (never accumulates)
  const modelMsg = runtimeV2ValidationVisualMessage(aggregate, run, live.validationVisualCapture);
  assert.ok(modelMsg);
  const modelImages = modelMsg.content.filter((part) => part.type === "image_url");
  assert.equal(modelImages.length, 1);
  assert.equal(modelImages[0].image_url.url, PNG_B);

  // UI taskFlow retains BOTH frames in order, excluded from process archive folding
  const visualBlocks = presentation.taskFlow.filter((block) => block.variant === "validation_visual_capture");
  assert.equal(visualBlocks.length, 2);
  assert.equal(visualBlocks[0].validationVisual.status, "failed");
  assert.equal(visualBlocks[1].validationVisual.status, "passed");
  assert.equal(visualBlocks[0].image.thumbnailDataUrl, THUMB_A);
  assert.equal(visualBlocks[1].image.thumbnailDataUrl, THUMB_B);

  const archiveModel = buildTurnProcessArchiveModel({
    blocks: [
      ...presentation.taskFlow,
      { id: 99, type: "agent", turnId: run.turnId, visibility: "assistant_final", content: "修复后按钮布局已对齐。" },
    ],
    finalVisibleAgentIndex: presentation.taskFlow.length,
    language: "zh",
  });
  assert.ok(
    !archiveModel.steps.some((step) => step.items.some((item) => item.variant === "validation_visual_capture")),
    "validation screenshots must stay visible outside folded process archive",
  );

  // Persistence sanitizer strips full PNG previewDataUrl while keeping thumbnail + bounded metadata
  const persistedImage = sanitizeValidationVisualImageForPersist(visualBlocks[0].image);
  const persistedEvidence = sanitizeValidationVisualForPersist(visualBlocks[0].validationVisual);
  assert.equal(persistedImage.previewDataUrl, undefined);
  assert.equal(persistedImage.thumbnailDataUrl, THUMB_A);
  assert.equal(persistedEvidence.screenshotPath, ".MAIN/browser-validation/browser-1.png");
  assert.doesNotMatch(JSON.stringify({ persistedImage, persistedEvidence }), new RegExp(PNG_A.slice(-24)));

  // Model observation extraction stays read-only and separate
  const fullBlocks = [
    ...presentation.taskFlow,
    { id: 99, type: "agent", turnId: run.turnId, visibility: "assistant_final", content: "修复后按钮已不再遮挡页脚。" },
  ];
  const lastCaptureIdx = fullBlocks.findIndex((b) => b.id === visualBlocks[1].id);
  const observation = extractValidationVisualModelObservation(fullBlocks, lastCaptureIdx);
  assert.equal(observation, "修复后按钮已不再遮挡页脚。");

  // Pinning to Full Canvas creates paired asset + note nodes connected by a visual edge
  const decoded = decodeImageDataUrlToAssetBytes(PNG_B, "browser-validation-2");
  assert.ok(decoded && decoded.fileName === "browser-validation-2.png" && decoded.bytes.length > 0);

  const frame1 = extractValidationVisualFromBlock(visualBlocks[0], "zh", 0);
  const frame2 = extractValidationVisualFromBlock(visualBlocks[1], "zh", 1);
  const source = { sessionKey: "s1", turnId: "t1", messageId: "validation-visual:t1" };
  const answer = {
    id: "validation-visual:2:abc",
    view: "validation_visual",
    title: "验证截图 (2)",
    language: "zh",
    frames: [
      { id: frame1.id, evidence: frame1.evidence },
      {
        id: frame2.id,
        evidence: frame2.evidence,
        modelObservation: observation,
        assetMeta: {
          assetId: "asset-1234567890",
          fileName: "browser-validation-2.png",
          mime: "image/png",
          assetKind: "image",
          sizeBytes: decoded.bytes.length,
        },
      },
    ],
  };

  const quoteMd = canvasAnswerMarkdown(answer, 1, "zh");
  assert.match(quoteMd, /Checkout/);
  assert.match(quoteMd, /模型观察说明/);
  assert.doesNotMatch(quoteMd, /data:image/);

  const pinnedBoard = pinCanvasAnswer(createCanvasBoard(), source, answer);
  assert.equal(pinnedBoard.nodes.filter((n) => n.kind === "asset").length, 1);
  assert.equal(pinnedBoard.nodes.filter((n) => n.kind === "note").length, 2);
  assert.equal(pinnedBoard.visualEdges?.length, 1);
  assert.equal(pinnedAnswerIds(pinnedBoard, source, answer.id).length, 3);
});
