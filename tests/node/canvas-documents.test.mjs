import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { readCanvasAnswer, pinCanvasAnswer } = load("src/lib/canvasAnswer.ts");
const { answerDraftOrigin, appendCanvasDraft, createAnswerDraft } = load("src/lib/canvasDocuments.ts");
const { createCanvasBoard, updateCanvasNode, normalizeCanvasBoard } = load("src/lib/canvasBoard.ts");
const { evaluateCanvas } = load("src/lib/canvasCompute.ts");
const source = { sessionKey: "project:42", turnId: "t", messageId: "12" };
const answer = readCanvasAnswer({
  view: "diagram", title: "Startup",
  nodes: [{ id: "a", title: "Entry" }, { id: "b", title: "Init" }],
  edges: [{ from: "a", to: "b", label: "calls" }],
}, "block");

test("answer drafts use an unambiguous session / turn / message / block address, independent of project contents", () => {
  const other = pinCanvasAnswer(createCanvasBoard(), source, answer);
  const { meta, board } = createAnswerDraft({ source, answer });
  assert.equal(meta.name, "Startup");
  assert.equal(meta.origin, answerDraftOrigin(source, answer.id));
  assert.equal(board.nodes.length, 2);
  assert.ok(board.nodes.every(node => !other.nodes.some(existing => existing.id === node.id)));
  for (const field of Object.keys(source)) {
    assert.notEqual(meta.origin, answerDraftOrigin({ ...source, [field]: "other" }, answer.id));
  }
  assert.notEqual(meta.origin, answerDraftOrigin(source, "other"));
  assert.notEqual(answerDraftOrigin({ ...source, turnId: "t:1", messageId: "2" }, "x"),
    answerDraftOrigin({ ...source, turnId: "t", messageId: "1:2" }, "x"));
});

test("explicitly importing a draft copies edited nodes and relationships once, without rewriting the originals", () => {
  const other = pinCanvasAnswer(createCanvasBoard(), { ...source, messageId: "different" }, answer);
  const { meta, board } = createAnswerDraft({ source, answer });
  const draft = updateCanvasNode(board, board.nodes[0].id, { markdown: "Edits", x: 500 });
  const before = JSON.stringify([other, draft]);
  const next = appendCanvasDraft(other, draft, meta.origin);
  assert.equal(JSON.stringify([other, draft]), before);
  assert.deepEqual(next.nodes.slice(0, 2), other.nodes);
  assert.equal(next.nodes[2].markdown, "Edits");
  assert.ok(next.nodes[2].y > other.nodes[1].y + other.nodes[1].height);
  assert.equal(next.nodes[3].x - next.nodes[2].x, draft.nodes[1].x - draft.nodes[0].x);
  assert.equal(next.edges.length, 0);
  assert.deepEqual(next.visualEdges[0], other.visualEdges[0]);
  assert.equal(next.visualEdges[1].source, next.nodes[2].id);
  assert.equal(next.visualEdges[1].target, next.nodes[3].id);
  assert.equal(next.visualEdges[1].label, "calls");
  assert.equal(new Set([...next.nodes, ...draft.nodes].map(n => n.id)).size, 6);
  assert.equal(appendCanvasDraft(next, draft, meta.origin), next);
  assert.equal(appendCanvasDraft(other, createCanvasBoard(), meta.origin), other);
});

test("copied calculation ports keep their direction, values and schema on reload", () => {
  const calculation = readCanvasAnswer({ view: "compute", title: "Time", nodes: [
    { id: "a", kind: "parameter", title: "Tasks", min: 1, max: 10, step: 1, value: 5 },
    { id: "b", kind: "constant", title: "Minutes", value: 3 },
    { id: "c", kind: "calculate", title: "Total", op: "multiply", left: "a", right: "b" },
    { id: "d", kind: "display", title: "Result", input: "c" },
  ] }, "calc");
  const { meta, board } = createAnswerDraft({ source, answer: calculation });
  const next = appendCanvasDraft(pinCanvasAnswer(createCanvasBoard(), source, answer), board, meta.origin);
  const restored = normalizeCanvasBoard(JSON.parse(JSON.stringify(next)));
  assert.equal(restored.schemaVersion, board.schemaVersion);
  assert.equal(restored.visualEdges.length, 1);
  assert.deepEqual(restored.edges.map(edge => edge.targetHandle), board.edges.map(edge => edge.targetHandle));
  assert.equal(evaluateCanvas(restored).get(restored.nodes.at(-1).id).value, 15);
  assert.equal(appendCanvasDraft(restored, board, meta.origin), restored);
});
