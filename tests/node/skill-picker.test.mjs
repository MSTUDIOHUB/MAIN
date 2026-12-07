import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

let catalogInput;
let snapshot = { entries: [] };
const source = ts.transpileModule(fs.readFileSync("src/lib/skillPicker.ts", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const module = { exports: {} };
new Function("exports", "module", "require", source)(module.exports, module, (name) => {
  if (name === "./agentSkills") return {
    loadSkillCatalog: async (input) => { catalogInput = input; return snapshot; },
    skillReference: (_snapshot, id) => `s:${id.padEnd(8, "0")}`,
  };
  throw new Error(`Unexpected import ${name}`);
});
const picker = module.exports;
const { decodeSkillDraft, displaySkillMentions, encodeSkillDraft } = createTsModuleLoader()("src/lib/skillMentions.ts");
const entry = (id, name, rest = {}) => ({ id, name, description: "Inspect changes", source: "personal", platformSource: "codex", entryPath: `/skills/${id}/SKILL.md`, allowImplicitInvocation: true, ...rest });

test("dollar completion opens only at a valid token and cursor boundary", () => {
  for (const [value, expected] of [["$", { anchor: 0, query: "" }], ["Use $review", { anchor: 4, query: "review" }], ["第一行\n$场景-check", { anchor: 4, query: "场景-check" }]]) {
    assert.deepEqual(picker.getSkillPickerSession(value, value.length), expected);
  }
  for (const value of ["cost$100", "\\$review", "${HOME}", "$review done", "$review\n", "$$review", "Use $review,", "用$review"]) {
    assert.equal(picker.getSkillPickerSession(value, value.length), null, value);
  }
  for (const cursor of [-1, 100, 1.5]) assert.equal(picker.getSkillPickerSession("$", cursor), null);
});

test("selecting a Skill consumes its query while preserving surrounding prose and punctuation", () => {
  for (const [value, cursor, expected, nextCursor] of [
    ["Use $rev", 8, "Use", 3],
    ["Use $rev then inspect", 8, "Use then inspect", 3],
    ["Use $review then inspect", 8, "Use then inspect", 3],
    ["$rev\nnext", 4, "\nnext", 0],
    ["$rev.", 4, ".", 0],
    ["$rev, next", 4, ", next", 0],
    ["$rev。下一步", 4, "。下一步", 0],
    ["Use $ab𠮷z then inspect", 7, "Use then inspect", 3],
  ]) {
    const session = picker.getSkillPickerSession(value, cursor);
    assert.deepEqual(picker.removeSkillPickerToken(value, cursor, session), { value: expected, cursor: nextCursor });
  }
  const stale = { anchor: 4, query: "rev" };
  assert.equal(picker.removeSkillPickerToken("Use $other", 10, stale), null);
  assert.equal(picker.removeSkillPickerToken("Before $rev", 11, stale), null);
});

test("picker includes admitted manual Skills and gives every Skill a reference independent of its displayed name", () => {
  const entries = [entry("first", "review"), entry("second", "review"), entry("manual", "scene-check", { allowImplicitInvocation: false }),
    entry("punct", "scene.check"), entry("space", "Scene Check"), entry("namedref", "s:abcdef12")];
  const original = JSON.stringify(entries);
  const candidates = picker.buildSkillPickerCandidates({ entries });
  assert.deepEqual(candidates.slice(0, 2).map((item) => item.reference), ["s:first000", "s:second00"]);
  assert.equal(candidates[2].reference, "s:manual00");
  assert.equal(candidates[2].manualOnly, true);
  assert.ok(candidates.slice(3).every((item) => item.reference.startsWith("s:")));
  assert.equal(JSON.stringify(entries), original);
  assert.ok(picker.filterSkillPickerCandidates(candidates, "SCENE").some((item) => item.name === "scene-check"));
  assert.equal(picker.filterSkillPickerCandidates([
    { ...candidates[0], name: "Only description", description: "scene guidance" }, ...candidates,
  ], "scene").at(-1).name, "Only description", "name matches rank before description-only matches");
  assert.equal(picker.filterSkillPickerCandidates(candidates, "Codex").length, entries.length);
  assert.deepEqual(picker.filterSkillPickerCandidates(candidates, "not-found"), []);
});

test("fresh picker loading uses registered Skills and the same external admission inputs as a Run", async () => {
  snapshot = { entries: [entry("manual", "manual", { allowImplicitInvocation: false })] };
  const selections = [{ entryPath: "/skills/manual/SKILL.md", workspaceScope: "/project", mode: "manual" }];
  const sources = { codex: true, claude: false, gemini: false, custom: true };
  const items = await picker.loadSkillPickerCandidates({
    workspace: "/project", skills: [{ id: "panel" }], externalSkillSelections: selections,
    externalSkillSources: sources,
  });
  assert.deepEqual(catalogInput.skills.map((item) => item.id), ["panel"]);
  assert.equal(catalogInput.workspace, "/project");
  assert.deepEqual(catalogInput.externalSkillSelections, selections);
  assert.notEqual(catalogInput.externalSkillSelections[0], selections[0]);
  assert.deepEqual(catalogInput.externalSkillSources, sources);
  assert.notEqual(catalogInput.externalSkillSources, sources);
  assert.equal(items[0].manualOnly, true);
});

test("queued Skill labels are recoverable and stay separate from manually typed mentions", () => {
  const first = { name: "Unity [UI] 🌱", reference: "s:1234abcd" };
  const second = { name: "Unity UI", reference: "s:4321abcd" };
  const text = "请检查界面\n$typed-skill\n";
  const encoded = encodeSkillDraft(text, [first, second]);
  assert.deepEqual(decodeSkillDraft(encoded), { text, skills: [first, second] });
  assert.deepEqual(decodeSkillDraft(`${encodeSkillDraft("", [second])}\n\n${encoded}`), { text, skills: [second, first] });
  assert.match(displaySkillMentions(encoded), /\$Unity \[UI\] 🌱 \$Unity UI$/u);
});

test("imported Skills retain their collection name and can be searched by it", () => {
  const items = picker.buildSkillPickerCandidates({ entries: [
    entry("bundle-entry", "scene-review", { source: "package", packageName: "Unity Skills" }),
    entry("native-entry", "native-review"),
  ] });
  assert.equal(items[0].sourceLabel, "技能包");
  assert.equal(items[0].packageName, "Unity Skills");
  assert.equal(items[1].packageName, undefined);
  assert.deepEqual(picker.filterSkillPickerCandidates(items, "Unity Skills").map((item) => item.id), ["bundle-entry"]);
});

test("picker labels built-in Skills distinctly without requiring retired builtinEngineeringSkillModes", async () => {
  const candidates = picker.buildSkillPickerCandidates({
    entries: [
      entry("builtin:sample:guide", "sample-guide", {
        source: "panel",
        isBuiltIn: true,
        entryPath: null,
        allowImplicitInvocation: false,
      }),
    ],
  });
  assert.equal(candidates[0].sourceLabel, "内置技能");
  assert.equal(candidates[0].manualOnly, true);
  assert.equal(candidates[0].reference, "s:builtin:sample:guide");

  snapshot = { entries: [] };
  await picker.loadSkillPickerCandidates({
    workspace: "/project",
    skills: [],
    externalSkillSelections: [],
  });
  assert.equal("builtinEngineeringSkillModes" in catalogInput, false);
});
