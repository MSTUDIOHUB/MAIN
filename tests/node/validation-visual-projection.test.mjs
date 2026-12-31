import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

  const runtime = load("src/lib/runtime/index.ts");
  const live = load("src/store/runtime/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const {
    captureRuntimeV2ValidationVisual,
    runtimeV2TurnVisualAttachments,
    runtimeV2ValidationVisualMessage,
  } = load("src/store/runtime/executionValidationVisual.ts");
  const { createRuntimeV2ProjectionPort } = load("src/store/runtime/projectionPort.ts");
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
  const [firstNote, image, secondNote] = pinnedBoard.nodes;
  assert.equal(image.y, secondNote.y);
  assert.ok(secondNote.x - (image.x + image.width) >= 140, "label and handles fit between the cards");
  assert.ok(image.y - (firstNote.y + firstNote.height) >= 200, "a note without an image still leaves room for its prompt");
  const edited = { ...pinnedBoard, nodes: [{ ...firstNote, x: 777, y: 123 }, image, secondNote] };
  assert.equal(pinCanvasAnswer(edited, source, answer), edited, "opening the answer again preserves the user's layout");
});

test("structured command paths stay within each JSON value and inside the workspace", () => {
  const { extractCandidateWorkspaceImagePaths: extract } = createTsModuleLoader()("src/lib/validationVisual.ts");
  const root = "/tmp/Project With Spaces";
  const result = { report: root + "/build/check.json", review: root + "/build/hero one.png" };
  const other = { outputs: [{ path: root + "/build/two.webp" }, { path: "./build/三.jpg" }],
    inputs: [root + "/original.png"], debug: "https://example.org/hidden.png", unrelated: "/outside/image.png" };
  assert.deepEqual(extract(JSON.stringify(result), root), ["build/hero one.png"]);
  assert.deepEqual(extract(JSON.stringify([result, other], null, 2), root),
    ["build/hero one.png", "build/two.webp", "build/三.jpg"]);
  assert.deepEqual(extract("ok\n" + JSON.stringify(result) + "\n" + JSON.stringify(other), root, 2),
    ["build/hero one.png", "build/two.webp"]);
  assert.deepEqual(extract(JSON.stringify({ report: "C:\\Demo\\log.json", images: ["C:\\Demo\\shot one.png", "D:\\external.png"] }), "C:\\Demo"),
    ["shot one.png"]);
  assert.deepEqual(extract('Saved "' + root + '/out 1.png" and "next test.jpg" (ok)', root),
    ["out 1.png", "next test.jpg"]);
  assert.deepEqual(extract('Saved ' + root + '/one.png "two.png" /outside dir/secret.png', root),
    ["one.png", "two.png"]);
  assert.deepEqual(extract(root + "/report.json " + root + "/three.png", root), ["three.png"]);
  assert.deepEqual(extract(JSON.stringify({ images: ["../escape.png", root + "-other/private.png", "file:///private.jpg",
    "data:image/png;base64,a.png", "dir/../bad.png", "ok.png", "ok.png"] }), root), ["ok.png"]);
});

test("run_command captures fresh workspace screenshots (including paths with spaces), rejects stale files, deduplicates follow-ups, and keeps model context to one frame", async () => {
  const workspace = "/tmp/Vibe Coding Projects/podcraft-demo";
  const baseTime = 1_700_000_010_000;
  const metaByPath = {
    "artifacts/glossary-panel.png": { path: "artifacts/glossary-panel.png", sizeBytes: 156030, modifiedMs: baseTime + 500 },
    "artifacts/glossary-panel-add.png": { path: "artifacts/glossary-panel-add.png", sizeBytes: 125680, modifiedMs: baseTime + 600 },
    "artifacts/old-logo.png": { path: "artifacts/old-logo.png", sizeBytes: 8000, modifiedMs: baseTime - 60_000 },
  };
  const imagesByPath = {
    "artifacts/glossary-panel.png": PNG_A,
    "artifacts/glossary-panel-add.png": PNG_B,
  };
  let thumbIdx = 0;
  const load = createTsModuleLoader({
    "../../utils/imageUtils": {
      createPersistedImageThumbnail: async () => (++thumbIdx === 1 ? THUMB_A : THUMB_B),
      MAX_PERSISTED_IMAGE_THUMBNAIL_CHARS: 24_000,
      getRegisteredPersistedImageThumbnail: () => undefined,
    },
    "@tauri-apps/api/core": {
      invoke: async (name, args) => {
        if (name === "get_file_metadata") {
          assert.equal(args.workspace, workspace);
          const entry = metaByPath[args.path];
          if (!entry) throw new Error("FILE_METADATA_NOT_FOUND");
          return entry;
        }
        if (name === "read_workspace_image") {
          assert.equal(args.workspace, workspace);
          return imagesByPath[args.path];
        }
        return {};
      },
    },
  });

  const runtime = load("src/lib/runtime/index.ts");
  const live = load("src/store/runtime/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const {
    captureRuntimeV2CommandVisuals,
    captureRuntimeV2ValidationVisual,
    runtimeV2TurnVisualAttachments,
    runtimeV2ValidationVisualMessage,
  } = load("src/store/runtime/executionValidationVisual.ts");
  const { createRuntimeV2ProjectionPort } = load("src/store/runtime/projectionPort.ts");
  const { extractCandidateWorkspaceImagePaths, sanitizeValidationVisualForPersist } = load("src/lib/validationVisual.ts");

  const extracted = extractCandidateWorkspaceImagePaths(
    [
      "OK: /tmp/Vibe Coding Projects/podcraft-demo/artifacts/glossary-panel.png (156030 bytes)",
      "Saved ./artifacts/glossary-panel-add.png",
      "Stale artifacts/old-logo.png",
      "Outside /etc/secret.png",
    ].join("\n"),
    workspace,
  );
  assert.deepEqual(extracted, [
    "artifacts/glossary-panel.png",
    "artifacts/glossary-panel-add.png",
    "artifacts/old-logo.png",
  ]);

  const run = { sessionKey: "s2", sessionEpoch: "e2", turnId: "t2", runId: "r2", parentRunId: null, attemptId: "a2" };
  let presentation = {
    harnessRunMarker: { ...run, status: "running" },
    taskFlow: [{ id: 1, type: "user", content: "实现后截图给我看", turnId: run.turnId }],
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
    context: { turnId: run.turnId, runWorkspace: workspace, runSessionKey: run.sessionKey, phaseLanguage: "zh", runtimeRunIntent: "execute" },
    get: () => ({}),
    live,
    now: () => baseTime + 1_000,
    nextId: (scope) => `${scope}-1`,
    logStoreEvent: () => {},
  };

  let aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "turn.admitted", sequence: 0, eventId: "a0", at: 1,
    turn: { workspaceKey: workspace, sessionKey: "s2", sessionEpoch: "e2", clientSubmissionId: "sub2", turnId: "t2" },
    strategy: "execute", objective: "Screenshot panel", acceptanceCriteria: [], constraints: [],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "run.started", sequence: 1, eventId: "a1", at: 2, run, phase: "validating",
  });

  // Strict allowed-dir policy still rejects arbitrary paths for browser_evaluate.
  const evalCmd = { run, kind: "execute_validation", phase: "validating", idempotencyKey: "eval-strict", payload: { toolName: "browser_evaluate", arguments: {} } };
  assert.equal(await captureRuntimeV2ValidationVisual(ports, evalCmd, "browser_evaluate", { screenshotPath: "src/secret.png" }, new AbortController().signal), false);

  const cmd = { run, kind: "execute_tool", phase: "validating", idempotencyKey: "cmd-shot-1", payload: { toolName: "run_command", arguments: { command: "node scripts/screenshot-glossary.mjs" } } };
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "command.scheduled", sequence: 2, eventId: "a2", at: 3, run, command: cmd,
  });
  await projection.publish({ aggregate, audience: "timeline", projection: { markdown: "run screenshot script", dedupeKey: "tl-cmd-1" } });

  const capturedCount = await captureRuntimeV2CommandVisuals(
    ports,
    cmd,
    {
      exitCode: 0,
      success: true,
      timedOut: false,
      durationMs: 1200,
      stdout: "OK: /tmp/Vibe Coding Projects/podcraft-demo/artifacts/glossary-panel.png (156030 bytes)\nOK: artifacts/glossary-panel-add.png\nOld: artifacts/old-logo.png",
      stderr: "",
    },
    { command: "node scripts/screenshot-glossary.mjs" },
    baseTime,
    new AbortController().signal,
  );
  assert.equal(capturedCount, 2);

  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "tool.completed", sequence: 3, eventId: "a3", at: 4, run, idempotencyKey: "cmd-shot-1",
    status: "succeeded", effectKind: "external_operation", evidence: [],
  });
  await projection.publish({ aggregate, audience: "capsule_live", projection: { markdown: "captured 2", dedupeKey: "cap-cmd-1" } });

  // Model sees at most ONE latest screenshot.
  const modelMsg = runtimeV2ValidationVisualMessage(aggregate, run, live.validationVisualCapture);
  assert.ok(modelMsg);
  const modelImages = modelMsg.content.filter((part) => part.type === "image_url");
  assert.equal(modelImages.length, 1);
  assert.equal(modelImages[0].image_url.url, PNG_B);
  assert.match(modelMsg.content[0].text, /command execution/);

  // UI projects BOTH screenshots after the tool block with workspace-relative paths.
  const visualBlocks = presentation.taskFlow.filter((block) => block.variant === "validation_visual_capture");
  assert.equal(visualBlocks.length, 2);
  assert.equal(visualBlocks[0].validationVisual.screenshotPath, "artifacts/glossary-panel.png");
  assert.equal(visualBlocks[1].validationVisual.screenshotPath, "artifacts/glossary-panel-add.png");
  assert.equal(sanitizeValidationVisualForPersist(visualBlocks[0].validationVisual)?.screenshotPath, "artifacts/glossary-panel.png");
  assert.equal(sanitizeValidationVisualForPersist(visualBlocks[1].validationVisual)?.screenshotPath, "artifacts/glossary-panel-add.png");
  const { buildTurnValidationVisuals } = load("src/lib/chat/turnValidationVisuals.ts");
  const preview = buildTurnValidationVisuals(presentation.taskFlow, run.turnId, "zh");
  assert.equal(preview.cardsByBlock.size, 1);
  assert.deepEqual(preview.cardsByBlock.get(presentation.taskFlow.indexOf(visualBlocks[1])).frames, preview.frames);
  assert.equal(preview.frames.length, 2);

  // Follow-up command listing the same unchanged files must NOT re-capture duplicates.
  const cmdFollowUp = { run, kind: "execute_tool", phase: "validating", idempotencyKey: "cmd-ls-2", payload: { toolName: "run_command", arguments: { command: "ls artifacts" } } };
  const duplicateCount = await captureRuntimeV2CommandVisuals(
    ports,
    cmdFollowUp,
    { exitCode: 0, success: true, timedOut: false, durationMs: 20, stdout: "artifacts/glossary-panel.png\nartifacts/glossary-panel-add.png", stderr: "" },
    { command: "ls artifacts" },
    baseTime,
    new AbortController().signal,
  );
  assert.equal(duplicateCount, 0);
});

test("command previews use the latest capture positions and share deduplicated Canvas frames", () => {
  const load = createTsModuleLoader();
  const { buildTurnValidationVisuals } = load("src/lib/chat/turnValidationVisuals.ts");
  const { buildValidationVisualEvidence, validationImageDigest } = load("src/lib/validationVisual.ts");
  const shot = (toolCallId, name, pixels, overrides = {}) => ({
    type: "system", variant: "validation_visual_capture", turnId: "turn",
    validationVisual: {
      ...buildValidationVisualEvidence({ toolName: "run_command", toolCallId, args: { command: "npm test" },
        screenshotPath: "shots/" + name, output: { exitCode: 0 }, imageDigest: validationImageDigest(pixels), language: "zh" }),
      ...overrides,
    },
  });
  const blocks = [
    shot("one", "before.png", PNG_A),
    { type: "agent", visibility: "assistant_update", content: "Observed the first frame" },
    shot("one", "detail.png", PNG_B),
    shot("two", "before.png", PNG_A),
    shot("two", "copy.png", PNG_A),
    shot("three", "before.png", PNG_A, { diagnostics: ["New warning"] }),
  ];
  const original = JSON.stringify(blocks);
  const visual = buildTurnValidationVisuals(blocks, "turn", "zh");
  assert.deepEqual([...visual.cardsByBlock.keys()], [2, 4, 5]);
  assert.deepEqual(visual.frames.map(frame => frame.evidence.toolCallId), ["one", "two", "three"]);
  assert.deepEqual(visual.frames.map(frame => frame.evidence.title), ["detail.png", "copy.png", "before.png"]);
  const duplicate = visual.cardsByBlock.get(4).frames[0];
  assert.equal(duplicate, visual.frames[1]);
  assert.equal(duplicate.id, blocks[0].validationVisual.id);
  assert.equal(duplicate.evidence.facts[0].value, "3 次");
  assert.equal(duplicate.modelObservation, "Observed the first frame");
  assert.equal(JSON.stringify(blocks), original);

  const repeatedOnly = buildTurnValidationVisuals([blocks[0], blocks[3]], "turn", "en");
  assert.deepEqual([...repeatedOnly.cardsByBlock.keys()], [1]);
  assert.equal(repeatedOnly.frames[0].evidence.facts[0].value, "×2");
  const legacy = buildTurnValidationVisuals([shot("", "x.png", PNG_A), shot("", "y.png", PNG_B)], "turn", "en");
  assert.equal(legacy.cardsByBlock.size, 2, "unknown commands cannot be grouped by matching text");
});

test("requiredCapabilities external_interaction exposes browser_evaluate after core tools without adding it to CORE_DEFAULT_TOOL_NAMES", () => {
  const load = createTsModuleLoader();
  const runtime = load("src/lib/runtime/index.ts");
  const auth = load("src/store/runtime/executionAuthorizationContext.ts");
  const discovery = load("src/lib/toolSearch.ts");
  const { createRuntimeV2LiveExecutionState } = load("src/store/runtime/executionTypes.ts");

  assert.equal(discovery.CORE_DEFAULT_TOOL_NAMES.has("browser_evaluate"), false);
  assert.equal(discovery.CORE_DEFAULT_TOOL_NAMES.has("computer_use"), false);

  const sessionKey = "cap-browser-eval-session";
  const turn = { workspaceKey: "/repo", sessionKey, sessionEpoch: "e", clientSubmissionId: "sub", turnId: "t" };
  const run = { sessionKey, sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  let aggregate = runtime.transition(null, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "turn.admitted", sequence: 0, eventId: "admit", at: 1,
    turn, strategy: "execute", objective: "Build panel and screenshot result", constraints: [],
    acceptanceCriteria: ["Build panel and screenshot result", "panel"], acceptanceEvidenceRequirements: [null, "visual"],
    acceptanceCriterionIds: ["criterion-user-objective", "direct-outcome-1"],
  });
  aggregate = runtime.transition(aggregate, {
    schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION,
    type: "run.started", sequence: 1, eventId: "start", at: 2, run, phase: "observing",
  });
  const command = { run, kind: "request_model", idempotencyKey: "m", phase: "observing", payload: { mode: "execute" } };
  const ports = {
    get: () => ({ currentWorkspace: "/repo", config: {}, runtimeV2Checkpoints: { t: runtime.createRuntimeV2Checkpoint({ aggregate, revision: 2, updatedAt: 2 }) } }),
    live: createRuntimeV2LiveExecutionState(),
    context: {
      turnId: "t", runWorkspace: "/repo", runSessionKey: sessionKey, runtimeRunIntent: "execute", phaseLanguage: "zh",
      requiredCapabilities: ["workspace_read", "workspace_write", "command", "external_interaction"],
    },
  };
  const defs = auth.providerToolDefinitionsForCommand(ports, command);
  const names = defs.map((tool) => tool.function.name);
  assert.ok(names.includes("browser_evaluate"), "expected browser_evaluate to be exposed for external_interaction");
  assert.equal(names.includes("computer_use"), false, "computer_use must remain opt-in via tool_search");
  assert.ok(names.indexOf("browser_evaluate") > names.indexOf("read_file"), "browser_evaluate should be appended after core tools");
  const { normalizeRuntimeV2ProviderToolCalls } = load("src/store/runtime/executionProviderToolSchema.ts");
  for (const name of ["run_command", "browser_evaluate"]) {
    const schema = defs.find(tool => tool.function.name === name).function.parameters;
    assert.deepEqual(schema.properties.criterion_ids.items.enum, ["direct-outcome-1"]);
    assert.equal(schema.required?.includes("criterion_ids") ?? false, false);
    const args = name === "run_command" ? { command: "npm test" } : { url: "http://localhost", checks: "visible: #panel" };
    const [call] = normalizeRuntimeV2ProviderToolCalls([{ id: "check", name, arguments: {
      ...args, criterion_ids: ["direct-outcome-1"],
    } }], defs, "/repo");
    assert.deepEqual(call.arguments.criterion_ids, ["direct-outcome-1"]);
  }
});

test("remote control projector sends bounded JPEG thumbnails and metadata without full PNG or host paths", () => {
  const load = createTsModuleLoader();
  const { projectTaskBlocks, projectHistoryPage } = load("src/lib/remoteControl/projector.ts");

  const blocks = Array.from({ length: 10 }, (_, idx) => ({
    id: idx + 1,
    turnId: "turn-1",
    type: "system",
    variant: "validation_visual_capture",
    content: "",
    image: {
      id: `command_screenshot:c${idx}:artifacts/shot-${idx}.png`,
      kind: "image",
      label: `shot-${idx}.png`,
      path: `artifacts/shot-${idx}.png`,
      status: "ready",
      previewDataUrl: PNG_A,
      thumbnailDataUrl: THUMB_A,
    },
    validationVisual: {
      id: `command_screenshot:c${idx}:artifacts/shot-${idx}.png`,
      source: "command_screenshot",
      toolName: "run_command",
      toolCallId: `c${idx}`,
      status: "captured",
      title: `shot-${idx}.png`,
      screenshotPath: `artifacts/shot-${idx}.png`,
      summary: `shot-${idx}.png · 12 KB`,
      facts: [{ id: "screenshot_path", label: "截图路径", value: `artifacts/shot-${idx}.png` }],
    },
  }));

  const projected = projectTaskBlocks(blocks, false, "zh");
  assert.equal(projected.length, 10);
  const withThumbs = projected.filter((block) => block.validationVisual?.thumbnailDataUrl);
  assert.equal(withThumbs.length, 8, "thumbnails must be capped to the newest 8 frames");
  assert.equal(projected[0].validationVisual?.thumbnailDataUrl, undefined);
  assert.equal(projected[0].validationVisual?.screenshotPath, "artifacts/shot-0.png");
  assert.equal(projected[9].validationVisual?.thumbnailDataUrl, THUMB_A);
  assert.doesNotMatch(JSON.stringify(projected), new RegExp(PNG_A.slice(-24)));

  const page = projectHistoryPage(blocks, false, undefined, undefined, "zh");
  assert.equal(page.blocks.length, 10);
  const fresh = blocks.map(block => ({ ...block, validationVisual: { ...block.validationVisual, imageDigest: "a".repeat(64) } }));
  const merged = projectTaskBlocks(fresh, false, "zh");
  assert.equal(merged.length, 1);
  assert.equal(merged[0].validationVisual.facts[0].value, "10 次");
  assert.equal(merged[0].validationVisual.thumbnailDataUrl, THUMB_A);
  assert.equal(merged[0].validationVisual.imageDigest, undefined);
});

function commandCaptureFixture() {
  const workspace = "/project";
  const files = new Map();
  const operations = [], logs = [];
  const load = createTsModuleLoader({
    "@tauri-apps/api/core": { invoke: async (method, args) => {
      operations.push([method, args.path]);
      if (args.workspace !== workspace || args.fullAccess) throw Error("workspace mismatch");
      const file = files.get(args.path);
      if (!file) throw Error("FILE_METADATA_NOT_FOUND: secret native error");
      if (method === "get_file_metadata") return { path: args.path, sizeBytes: file.sizeBytes ?? 100, modifiedMs: file.time ?? 1100 };
      if (file.fail) throw Error("secret native error");
      if (file.replace) file.time = 1150;
      if (method === "read_file_window") return { content: file.text, truncated: file.truncated ?? false };
      if (method === "read_workspace_image") return file.data;
      throw Error(method);
    } },
    "../../utils/imageUtils": { createPersistedImageThumbnail: async () => THUMB_A },
  });
  const { captureRuntimeV2CommandVisuals } = load("src/store/runtime/executionValidationVisual.ts");
  const live = {};
  const run = { turnId: "t", runId: "r", sessionKey: "s", sessionEpoch: "e", attemptId: "a" };
  const ports = { now: () => 1200, live, logStoreEvent: (event, data) => logs.push({ event, ...data }),
    context: { runWorkspace: workspace, phaseLanguage: "en" } };
  const capture = (stdout, { phase = "validating", args = {}, baseline, output, signal = new AbortController().signal } = {}) =>
    captureRuntimeV2CommandVisuals(ports, { kind: "execute_tool", phase, run, idempotencyKey: "call" },
      { stdout, exitCode: 0, success: true, ...output }, { command: "render --token secret", ...args }, 1000, signal, baseline);
  return { operations, files, live, logs, capture, load, run, ports };
}

test("a fresh output manifest supplies only its declared images and retains the preview within the limit", async () => {
  const { files, operations, live, logs, capture } = commandCaptureFixture();
  const bytes = Buffer.from(PNG_B.split(",")[1], "base64");
  const outputs = Array.from({ length: 6 }, (_, n) => ({ path: "layers/frame " + n + ".png" }));
  for (const { path } of outputs) files.set("build/" + path, { data: PNG_A });
  files.set("build/overview.png", { sizeBytes: bytes.length, data: PNG_B });
  files.set("build/products.json", { text: JSON.stringify({
    inputs: ["source.png"], diagnostics: ["diagnostic.png"],
    outputs: ["../other.png", "/outside/private.png", ...outputs,
      { path: "overview.png", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }],
    display: { preview: { file: "overview.png" } },
  }) });
  const stdout = JSON.stringify({ output: "/project/build", metadata: "/project/build/products.json", files: 7 });
  assert.equal(await capture(stdout, { phase: "observing" }), 6);
  assert.deepEqual(live.pendingValidationVisualProjections.map(c => c.screenshotPath),
    [...outputs.slice(0, 5).map(e => "build/" + e.path), "build/overview.png"]);
  assert.equal(live.validationVisualCapture.imageDataUrl, PNG_B);
  assert.equal(operations.filter(([method]) => method === "read_workspace_image").length, 6);
  assert.ok(operations.every(([, path]) => files.has(path)));
  assert.deepEqual(logs, []);
});

test("direct JSON captures take precedence and explicit declarations cannot be bypassed by a manifest", async () => {
  const { files, operations, capture, logs } = commandCaptureFixture();
  files.set("out/image.png", { data: PNG_A });
  const stdout = JSON.stringify({ report: "/project/out/result.json", review: "/project/out/image.png" });
  assert.equal(await capture(stdout, { args: { screenshot_paths: ["other.png"] } }), 0);
  assert.equal(logs.at(-1).reason, "baseline_unavailable");
  assert.equal(await capture(stdout, { args: { background: true } }), 0);
  assert.equal(await capture(stdout, { output: { exitCode: 2 } }), 0);
  assert.equal(await capture(stdout, { output: { timedOut: true } }), 0);
  assert.equal(operations.length, 0);
  assert.equal(await capture(stdout), 1);
  assert.ok(operations.every(([, path]) => path === "out/image.png"));
});

test("outside validation only named output images qualify, even among unrelated listings", async () => {
  const { files, operations, live, logs, capture } = commandCaptureFixture();
  const opts = { phase: "observing", args: { cwd: "app" } };
  files.set("app/app/result.png", { data: PNG_A });
  files.set("app/preview.jpg", { data: PNG_B });
  const listing = { files: ["other.png"], inputs: { preview: "source.png" }, debug: { path: "trace.png" } };
  assert.equal(await capture(JSON.stringify(listing) + "\ncurrent.png", opts), 0);
  assert.equal(operations.length, 0);
  const result = { ...listing, outputs: [{ path: "./app/result.png" }], previewPath: "preview.jpg" };
  assert.equal(await capture(JSON.stringify(result), opts), 2);
  assert.deepEqual(live.pendingValidationVisualProjections.map(c => c.screenshotPath), ["app/app/result.png", "app/preview.jpg"]);
  assert.ok(operations.every(([, path]) => files.has(path)));
  assert.deepEqual(logs, []);
});

test("dynamic filenames use the command cwd while declared screenshot paths remain workspace relative", async () => {
  const { files, operations, capture, logs } = commandCaptureFixture();
  files.set("app/out/image.png", { data: PNG_A });
  files.set("verified.png", { data: PNG_B });
  const args = { cwd: "app" };
  assert.equal(await capture("done", { args, output: { stderr: 'output: {"review":"./out/image.png"}' } }), 1);
  assert.equal(await capture("", { args: { ...args, screenshot_paths: ["verified.png"] },
    baseline: new Map([["verified.png", null]]) }), 1);
  assert.deepEqual(operations.filter(([op]) => op === "read_workspace_image").map(([, path]) => path),
    ["app/out/image.png", "verified.png"]);
  assert.equal(await capture("out/image.png", { args: { cwd: "/external" } }), 0);
  assert.equal(logs.at(-1).reason, "invalid_output_path");
});

test("manifest failures are observable and do not turn stale, changed, unrelated or mismatched files into captures", async () => {
  const { files, logs, operations, capture, live } = commandCaptureFixture();
  const ref = JSON.stringify({ manifest: "dist/files.json" });
  const text = JSON.stringify({ artifacts: ["result.png"] });
  for (const [file, reason] of [
    [{ text, time: 1000 }, "manifest_stale"],
    [{ text, time: 1201 }, "manifest_after_command"],
    [{ text, sizeBytes: 10000000 }, "manifest_size_out_of_range"],
    [{ text, truncated: true }, "manifest_incomplete"],
    [{ text, replace: true }, "manifest_changed_during_read"],
    [{ text: "invalid" }, "manifest_invalid_json"],
    [{ text: '{"inputs":["secret.png"],"outputs":["../escape.png","/outside/secret.png","next.json"]}' }, "manifest_no_image_outputs"],
  ]) {
    files.set("dist/files.json", file);
    assert.equal(await capture(ref), 0);
    assert.equal(logs.at(-1).reason, reason);
  }
  assert.ok(operations.every(([, path]) => path === "dist/files.json"));
  files.set("dist/files.json", { text: JSON.stringify({ artifacts: [
    { path: "result.png", sha256: "0".repeat(64) }, { file: "other.png", bytes: 123 }, "old.png",
  ] }) });
  files.set("dist/result.png", { data: PNG_A });
  files.set("dist/other.png", { data: PNG_B });
  files.set("dist/old.png", { data: PNG_A, time: 999 });
  assert.equal(await capture(ref), 0);
  assert.deepEqual(logs.slice(-3).map(e => e.reason), ["manifest_digest_mismatch", "manifest_size_mismatch", "stale"]);
  assert.equal(live.validationVisualCapture, undefined);
});

test("capture failure logs survive default filtering, omit untrusted output, and leave later candidates usable", async () => {
  const { files, logs, capture, live, load } = commandCaptureFixture();
  files.set("secret-read.png", { fail: true });
  files.set("changed.png", { data: PNG_A, replace: true });
  files.set("bad.png", { data: "data:text/plain;base64,secret" });
  files.set("good.png", { data: PNG_B });
  assert.equal(await capture(JSON.stringify({ images: ["secret-missing.png", "secret-read.png", "changed.png", "bad.png", "good.png"] })), 1);
  assert.deepEqual(logs.map(e => e.reason), ["not_found", "read_failed", "changed_during_read", "invalid_image_data"]);
  assert.equal(live.validationVisualCapture.screenshotPath, "good.png");
  const { selectStoreLogData, resolveStoreEventLogLevel } = load("src/lib/storeLogLevel.ts");
  const filter = load("src/lib/runtimeDebugLog.ts").createRuntimeDebugLogFilter();
  for (const { event, ...data } of logs) {
    assert.equal(event, "runtime_v2_validation_visual_capture_failed");
    assert.equal(resolveStoreEventLogLevel(event, data), "warn");
    assert.equal(filter(event, selectStoreLogData(event, data, false), false).commandKey, "call");
    assert.equal(data.turnId, "t");
    assert.equal(data.runId, "r");
    assert.match(data.pathHash, /^[a-f0-9]{16}$/);
  }
  assert.doesNotMatch(JSON.stringify(logs), /secret|\.png|base64|\/project|--token/);
});

test("browser capture failures are reported without logging normal non-screenshot calls or cancellations", async () => {
  const { load, ports, logs, run, files } = commandCaptureFixture();
  const { captureRuntimeV2ValidationVisual } = load("src/store/runtime/executionValidationVisual.ts");
  const path = ".MAIN/browser-validation/capture.png";
  const attempt = (output, signal = new AbortController().signal) =>
    captureRuntimeV2ValidationVisual(ports, { run, idempotencyKey: "browser" }, "browser_evaluate", output, signal);
  assert.equal(await attempt({ title: "page" }), false);
  assert.equal(await attempt({ screenshotPath: "other/secret.png" }), false);
  assert.equal(await attempt({ screenshotPath: path }), false);
  files.set(path, { data: "not an image" });
  assert.equal(await attempt({ screenshotPath: path }), false);
  await assert.rejects(attempt({ screenshotPath: path }, AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(logs.map(e => e.reason), ["invalid_output_path", "read_failed", "invalid_image_data"]);
  assert.ok(logs.every(e => e.commandKey === "browser" && e.sourceTool === "browser_evaluate"));
  assert.doesNotMatch(JSON.stringify(logs), /secret|\.png|base64/);
});

test("command screenshots require new stable output, never an unrelated file listing or a changed read", async () => {
  const workspace = "/demo";
  const path = "report/preview.png";
  let meta = { path, sizeBytes: 154, modifiedMs: 9999 };
  let replaceOnRead = false;
  let reads = 0;
  const load = createTsModuleLoader({
    "@tauri-apps/api/core": { invoke: async (method) => {
      if (method === "get_file_metadata") return { ...meta };
      if (method === "read_workspace_image") {
        reads++;
        if (replaceOnRead) meta.modifiedMs++;
        return PNG_A;
      }
      throw Error(method);
    } },
    "../../utils/imageUtils": { createPersistedImageThumbnail: async () => THUMB_A },
  });
  const { observeCommandImages } = load("src/store/runtime/executionCommandVisuals.ts");
  const { captureRuntimeV2CommandVisuals } = load("src/store/runtime/executionValidationVisual.ts");
  const live = load("src/store/runtime/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const ports = { live, now: () => 11000, context: { runWorkspace: workspace, phaseLanguage: "en" } };
  const signal = new AbortController().signal;
  const output = { stdout: "   " + path, exitCode: 0, success: true };
  const capture = (phase, args, baseline, record = output) =>
    captureRuntimeV2CommandVisuals(ports, { kind: "execute_tool", phase, run: {}, idempotencyKey: "job" },
      record, args, 10000, signal, baseline);
  assert.equal(await capture("validating", { command: "list" }), 0, "prior files inside the old tolerance are not new");
  meta.modifiedMs = 10001;
  assert.equal(await capture("observing", { command: "list" }), 0);
  const args = { command: "render --token private-value", screenshot_paths: ["../outside.png", path] };
  const before = await observeCommandImages(workspace, args, signal);
  assert.deepEqual([...before.keys()], [path]);
  assert.equal(await capture("acting", args, before), 0);
  assert.equal(reads, 0, "no image IO until a change is observed");
  meta.modifiedMs++;
  replaceOnRead = true;
  assert.equal(await capture("acting", args, before), 0);
  replaceOnRead = false;
  assert.equal(await capture("acting", args, before, { ...output, stdout: "" }), 1);
  const evidence = live.validationVisualCapture.evidence;
  assert.equal(evidence.screenshotPath, path);
  assert.ok(!JSON.stringify(evidence).includes("private-value"));
});

test("two fresh commands can produce the same frame without losing either receipt or resending retained pixels", async () => {
  const workspace = "/fixture";
  const path = "artifacts/preview.png";
  let modifiedMs = 10001, pixels = PNG_A;
  const load = createTsModuleLoader({
    "@tauri-apps/api/core": { invoke: async (method) => {
      if (method === "get_file_metadata") return { path, sizeBytes: 121, modifiedMs };
      if (method === "read_workspace_image") return pixels;
      throw Error(method);
    } },
    "../../utils/imageUtils": { createPersistedImageThumbnail: async () => THUMB_A },
  });
  const { captureRuntimeV2CommandVisuals, runtimeV2TurnVisualRequestContext } = load("src/store/runtime/executionValidationVisual.ts");
  const { groupValidationVisuals, validationImageDigest, sanitizeValidationVisualForPersist } = load("src/lib/validationVisual.ts");
  const { loadValidationWorkspaceImage } = load("src/lib/validationVisualImageCache.ts");
  const live = load("src/store/runtime/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const trace = [], events = [];
  const run = { sessionKey: "s", sessionEpoch: "e", turnId: "t", runId: "r", parentRunId: null, attemptId: "a" };
  const ports = { live, now: () => modifiedMs + 1, context: { runWorkspace: workspace, phaseLanguage: "zh" },
    logStoreEvent: (name, payload) => trace.push({ name, ...payload }) };
  const capture = async idempotencyKey => {
    modifiedMs++;
    const command = { run, idempotencyKey, kind: "execute_validation", phase: "validating" };
    const n = await captureRuntimeV2CommandVisuals(ports, command, { stdout: path, exitCode: 0, success: true },
      { command: "npm test" }, modifiedMs - 1, new AbortController().signal);
    assert.equal(n, 1);
    events.push({ type: "validation.completed", sequence: events.length, run, idempotencyKey, passed: true, evidence: [] });
    return sanitizeValidationVisualForPersist(live.validationVisualCapture.evidence);
  };
  const request = (idempotencyKey, endpoint = "model-A") =>
    runtimeV2TurnVisualRequestContext(ports, { run, idempotencyKey }, { events }, endpoint);
  const response = { type: "provider.responded", run, idempotencyKey: "ask", result: {
    toolCalls: [{ id: "next" }], commentary: "The default panel is shown.", diagnostics: [],
  } };
  const retained = [{ role: "assistant", content: response.result.commentary, tool_calls: [{ id: "next" }] }];
  const first = await capture("one");
  assert.equal(first.imageDigest, validationImageDigest(PNG_A));
  const sent = request("ask");
  const receipt = { ...sent.binding, requestAccepted: true, logicalImageParts: 1, serializedImageParts: 1 };
  sent.record({ ...receipt, serializedImageParts: 0 });
  events.push({ ...response, sequence: events.length });
  assert.ok(request("send-again").selectForHistory(retained)[0].content.some(p => p.type === "image_url"));
  sent.record(receipt);
  const next = await capture("two");
  assert.equal(next.imageDigest, first.imageDigest);
  const duplicate = request("again");
  assert.ok(duplicate.selectForHistory([])[0].content.some(p => p.type === "image_url"), "compaction drops the response");
  assert.ok(duplicate.selectForHistory([{ ...retained[0], content: "" }])[0].content.some(p => p.type === "image_url"),
    "a retained call ID cannot replace discarded observations");
  assert.ok(request("new-endpoint", "model-B").selectForHistory(retained)[0].content.some(p => p.type === "image_url"));
  const note = duplicate.selectForHistory(retained);
  assert.equal(duplicate.binding, null);
  assert.doesNotMatch(JSON.stringify(note), /image_url|base64/);
  assert.match(JSON.stringify(note), /matches the previously delivered image/);
  duplicate.record(undefined);
  assert.equal(trace.at(-1).omissionReason, "duplicate_content");
  assert.equal(trace.at(-1).captureCommandKey, "two");
  assert.equal(live.pendingValidationVisualProjections.length, 2);
  assert.equal(events.filter(event => event.type === "validation.completed").length, 2);
  events.push({ type: "tool.completed", sequence: events.length, run, idempotencyKey: "unity",
    status: "succeeded", effectKind: "observation", evidence: [] });
  live.unityGameViewCapture = { command: { run, idempotencyKey: "unity" }, imageDataUrl: PNG_B };
  const mixed = request("mixed");
  const images = mixed.selectForHistory(retained)[0].content.filter(part => part.type === "image_url");
  assert.deepEqual(images.map(part => part.image_url.url), [PNG_B]);
  assert.equal(mixed.binding.expectedImageParts, 1);
  mixed.record({ ...mixed.binding, requestAccepted: true, logicalImageParts: 1, serializedImageParts: 1 });
  assert.equal(live.unityGameViewCapture.sent, true);
  assert.equal(live.validationVisualCapture.sent, undefined);
  live.unityGameViewCapture = undefined;
  events.push({ type: "run.resumed", sequence: events.length, run });
  await capture("three");
  assert.ok(request("after-resume").selectForHistory(retained)[0].content.some(p => p.type === "image_url"));
  pixels = PNG_B;
  const changed = await capture("four");
  assert.notEqual(changed.imageDigest, first.imageDigest, "same thumbnail and filename, different originals");
  assert.equal((await loadValidationWorkspaceImage(workspace, path, first.imageDigest)).status, "missing");
  assert.equal((await loadValidationWorkspaceImage(workspace, path, changed.imageDigest)).dataUrl, PNG_B);
  const group = items => groupValidationVisuals(items, item => item, item => item.turnId || "t", (_, evidence) => evidence, "zh");
  const folded = group([first, changed, next]);
  assert.deepEqual(folded.map(item => item.id), [changed.id, next.id]);
  assert.equal(folded[1].facts[0].value, "2 次");
  assert.equal(next.facts.some(f => f.id === "capture_count"), false, "persisted receipts remain intact");
  assert.equal(group([first, { ...next, status: "failed" }, { ...next, turnId: "other" },
    { ...next, diagnostics: ["new warning"] }, { ...first, imageDigest: undefined }, { ...next, imageDigest: undefined }]).length, 6);
});

test("rendering and action effects come only from matching assertions and successful actions", () => {
  const { validationObservations } = createTsModuleLoader()("src/lib/planEvidence.ts");
  const actions = [{ id: "select", kind: "click", ok: true }];
  const check = { kind: "visible", target: "#preview", passed: true, causallyLinked: true, afterActionId: "select" };
  const observe = (assertion, input = actions, tool = "browser_evaluate") =>
    validationObservations(tool, { actions: input, assertions: [assertion] }, true);
  assert.deepEqual(observe(check), { captured: true, postAction: true, rendered: true });
  assert.deepEqual(observe(check, [], "run_command"), { captured: true });
  assert.deepEqual(observe({ ...check, kind: "no_errors", causallyLinked: false }), { captured: true });
  assert.equal(observe(check, []).postAction, undefined);
  assert.equal(observe({ ...check, afterActionId: "unrelated" }).postAction, undefined);
  assert.equal(observe({ ...check, causallyLinked: false, beforePassed: false, changedAfterAction: true }).postAction, undefined);
  assert.equal(observe({ ...check, passed: false }).rendered, undefined);
  assert.equal(observe({ ...check, kind: "window" }, actions, "computer_use").rendered, true);
});
