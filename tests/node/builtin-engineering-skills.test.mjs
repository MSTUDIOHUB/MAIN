import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader({
  "./ipc": () => ({
    discoverPersonalAgentSkills: async () => [],
    globSearch: async () => [],
    inspectGlobalSkillPackage: async () => {
      throw new Error("unused");
    },
    loadGlobalSkillPackageCatalog: async () => null,
    readFile: async () => "",
    readGlobalSkillPackageFile: async () => "",
    readAgentSkillResource: async () => "",
  }),
});

const builtin = load("src/lib/builtinEngineeringSkills.ts");
const agentSkills = load("src/lib/agentSkills.ts");

test("built-in engineering skill specs are complete, bounded, and adapted to MAIN tool boundaries", () => {
  const specs = builtin.listBuiltinEngineeringSkillSpecs();
  assert.deepEqual(
    specs.map((spec) => spec.name),
    ["systematic-debugging", "test-driven-development", "receiving-code-review"],
  );
  for (const spec of specs) {
    assert.ok(spec.description.trim().length > 20);
    assert.ok(spec.content.trim().length > 200);
    assert.ok(spec.content.length < 4096, `${spec.name} should stay concise for local-model context`);
    assert.doesNotMatch(spec.content, /superpowers:/);
    assert.doesNotMatch(spec.content, /\$\(/);
  }
});

test("default manual mode hides built-in engineering skills from implicit catalog while enabling $name activation", async () => {
  const modes = builtin.normalizeBuiltinEngineeringSkillModes(undefined);
  assert.deepEqual(modes, {
    "systematic-debugging": "manual",
    "test-driven-development": "manual",
    "receiving-code-review": "manual",
  });

  const baselineCatalog = await agentSkills.loadSkillCatalog({
    workspace: "",
    skills: [],
    userPrompt: "Please fix this bug.",
    builtinEngineeringSkillModes: modes,
  });
  assert.equal(baselineCatalog.entries.length, 3);
  assert.equal(agentSkills.listSkillCatalog(baselineCatalog).total, 0);
  assert.equal(agentSkills.renderSkillCatalogContext(baselineCatalog), "");
  assert.deepEqual(baselineCatalog.explicitSkillIds, []);

  for (const name of builtin.BUILTIN_ENGINEERING_SKILL_IDS) {
    const activated = await agentSkills.loadSkillCatalog({
      workspace: "",
      skills: [],
      userPrompt: `Use $${name} for this task.`,
      builtinEngineeringSkillModes: modes,
    });
    assert.deepEqual(activated.explicitSkillIds, [`builtin:engineering:${name}`]);
    const context = agentSkills.renderExplicitSkillActivationContext(activated);
    assert.match(context, new RegExp(`Name: ${name}`));
    assert.match(context, /state=fully-loaded/);
  }
});

test("auto and disabled modes control implicit catalog visibility and explicit blocking", async () => {
  const modes = builtin.normalizeBuiltinEngineeringSkillModes({
    "systematic-debugging": "auto",
    "test-driven-development": "disabled",
    "receiving-code-review": "manual",
  });

  const catalog = await agentSkills.loadSkillCatalog({
    workspace: "",
    skills: [],
    userPrompt: "Try $test-driven-development while debugging this crash.",
    builtinEngineeringSkillModes: modes,
  });

  assert.deepEqual(
    catalog.entries.map((entry) => entry.name),
    ["systematic-debugging", "receiving-code-review"],
  );
  assert.deepEqual(
    agentSkills.listSkillCatalog(catalog).entries.map((entry) => entry.name),
    ["systematic-debugging"],
  );
  assert.deepEqual(catalog.explicitSkillIds, []);
  const context = agentSkills.renderSkillCatalogContext(catalog, 2000, "debug crash");
  assert.match(context, /systematic-debugging/);
  assert.doesNotMatch(context, /receiving-code-review/);
  assert.doesNotMatch(context, /test-driven-development/);
});

test("omitting builtinEngineeringSkillModes preserves legacy catalog behavior and user skills override same-name built-ins", async () => {
  const legacy = await agentSkills.loadSkillCatalog({
    workspace: "",
    skills: [],
  });
  assert.equal(legacy.entries.length, 0);

  const overridden = await agentSkills.loadSkillCatalog({
    workspace: "",
    skills: [{
      id: "user-debug",
      name: "systematic-debugging",
      desc: "Custom team debugging workflow.",
      content: "CUSTOM_DEBUG_BODY",
      active: true,
    }],
    userPrompt: "Use $systematic-debugging",
    builtinEngineeringSkillModes: builtin.normalizeBuiltinEngineeringSkillModes({
      "systematic-debugging": "auto",
    }),
  });

  const matching = overridden.entries.filter((entry) => entry.name === "systematic-debugging");
  assert.equal(matching.length, 1);
  assert.equal(matching[0].id, "panel:user-debug");
  assert.equal(matching[0].content, "CUSTOM_DEBUG_BODY");
  assert.deepEqual(overridden.explicitSkillIds, ["panel:user-debug"]);
  assert.equal(overridden.warnings.length, 0);
});
