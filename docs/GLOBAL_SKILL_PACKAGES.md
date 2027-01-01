# Global Skill packages

Imported Skill packages are reusable user installations. Their storage identity is
separate from the workspace where a Turn executes. This follows the public
[Codex Skill scopes](https://developers.openai.com/codex/skills): user Skills
apply across repositories, while repository Skills retain a project scope.

## Owners

- `src-tauri/src/skill_packages.rs` owns bounded archive extraction, complete
  content identity, immutable payloads, manifests, and confined resource reads.
- The `skills` setting owns installation registration, enabled state and
  implicit-invocation preference. See `src/lib/globalSkillPackages.ts` and
  `src/lib/githubSkillUpdates.ts`. Cached payloads are not independently
  discovered or enabled.
- `src/lib/agentSkills.ts` builds a snapshot of admitted skills for the Turn.
  A prompt may contain short descriptions or selected instructions. Use
  `load_skill({operation:"list"})` for missing catalog details when needed.
  Check whether a selected body is complete before requesting more sections
  or references. Listing everything is optional.
- Existing workspace, Turn, tool, source-version, and approval owners continue
  to control effects. A Skill does not grant project, file, command, network,
  or Editor authority.

## Identity and migration

A global installation has an explicit `packageStorage` discriminator and a
verified package ID. An absent or empty legacy `workspaceScope` never means
global access. Legacy project packages retain their exact project boundary
until promotion succeeds.

Package identity covers the complete relative resource tree and file contents,
not its display name, ZIP packaging, or only `SKILL.md`. Identical imports reuse
one registration. Different resources or instructions retain different
identities even when names match. Reimport preserves the existing registration's
name, enabled state, and implicit-invocation preference.

Migration validates and copies before changing registration. It retains legacy
records on failure, preserves unrelated or concurrently changed settings, and
does not delete old project resources. Repeated migration and concurrent imports
of the same content are idempotent. Merging legacy duplicate preferences must
not reactivate a disabled or manually selected installation.

Immutable managed payloads remain cached when a preview is canceled or its
registration is removed. This avoids deleting shared content or resources held
by an admitted Turn. Removing registration excludes it from future catalogs;
cache presence does not reinstall it.

## Installation

The Skills panel previews a ZIP or public GitHub snapshot. Save registers the
package. The Unity integration settings can install `Unity-Technologies/skills`
from `main` in one step after verifying the returned source, branch and entries.
Both paths preserve the policy of an identical existing installation.
GitHub downloads report byte counts. A connection failure or interrupted body
can trigger one fresh download. Discarding the partial file keeps branch
snapshots separate. HTTP errors, size violations and extraction failures
return immediately.

The local and GitHub importers accept archives up to 256 MiB and 2,048 entries.
They keep the complete tree when it fits the 64 MiB payload limit. For larger
repositories, a single `skills/` tree at the top level or under one repository
wrapper can be imported with the root license. The selected files must still
fit the payload limit. The legacy workspace importer always uses the complete
tree and enforces its original limit.

## Invocation settings

`allowImplicitInvocation` sets the package default. Each registration stores
optional `packageEntryModes` keyed by exact relative `SKILL.md` path. An update
keeps settings for existing paths and drops removed paths. New paths inherit the
default. Both the settings UI and the next Turn use `resolvePackageSkillMode`.
Disabling a package suspends every entry while preserving its settings.
An author restriction in frontmatter or `agents/openai.yaml` always rules out
automatic matching. Disabled entries are omitted from both pickers and the
runtime catalog, including explicit activation.

## Local image models

The local oMLX settings page stores an optional image weights directory in
`local.imageModel`. The scanner checks indexed MFLUX components in the
configured oMLX model roots, the Hugging Face cache and the selected folder.
Incomplete downloads can be selected. The consuming skill verifies the
weights before releasing any model.

When enabled for a loopback oMLX run, foreground and background
`run_command` processes receive `MAIN_LOCAL_MODELS` as JSON with `provider`,
`port`, the run's execution `model` and the absolute `imageModel` path.
The [binding](../src/lib/localImageModels.ts) excludes credentials and
does not change the provider request or grant filesystem access. Clearing
the selection removes the binding for subsequent runs.

Skills that support swapping own the lifecycle. Verify the execution engine
and idle state before unloading. Wait for the image worker to exit before
restoring the same engine, including on failure. Leave unrelated models alone.

Canvas 2D also reads the optional image directory as its initial selection.
Its explicit user action calls [generate_canvas_image](../src-tauri/src/canvas_image.rs)
with a validated local model directory, prompt, sampling settings and optional PNG.
The embedded [MFLUX worker](../src-tauri/src/canvas_image_worker.py) runs offline
in the user-installed environment for a single job. It leaves the chat runtime
and oMLX lifecycle untouched. It never runs scripts from installed skill packages
or the weights directory. Pixel conversion, color keying and sprite sheet
extraction work without a model. PNGs use the existing Canvas vault and project
export flow. See [Canvas 2D](main-manual/canvas.md#2d-绘图).

## Manual GitHub updates

Public `githubSource` provenance (repository and branch) belongs to the user
registration, not the immutable manifest. A manual check downloads and verifies
a candidate snapshot without changing the installed reference. Applying replaces
only that registration's payload and entry metadata, preserving its ID, display
fields, enabled state, and invocation policy. Running catalogs retain the old
immutable payload; later admissions use the new reference.

Apply uses an exact registration-object compare-and-swap. Deletion, replacement,
policy edits, another update, or a changed source invalidate an older candidate.
A target version registered separately is an explicit conflict, never a silent
merge that could change another registration's policy. Failed synchronous
persistence rolls back only the exact update it committed in memory.

Reimporting identical content from GitHub can attach verified provenance to a
source-less registration while keeping its policy. It cannot overwrite an
already registered source. Ordinary ZIP imports never clear a known source.
No background auto-check or auto-update is scheduled.

## Read authority

Global references use the selected Skill's captured package ID and relative
resource path through `load_skill`. The native reader derives its managed root;
the model cannot supply another filesystem root. Paths must remain within the
registered resource tree and refer to bounded regular files. Traversal,
absolute paths, symlink escapes, special files, and content-version drift fail
closed.

A reference has its own version. Omit `expected_version` for its first
read, then use the returned continuation for that document. For a missing
instruction, inspect the actual request window and corresponding read receipt
before adding a new read, expanding the initial catalog or changing a budget.

Reference text is guidance evidence, not project source authority. It cannot
create an editable-source lease, change the Run workspace, or enable generic
external reads. Reading a script does not execute it. Script execution and
Unity CLI operations still use normal tools and independent authorization.

Repository and personal Skills keep their existing scopes and source controls.
A Skill package import does not install or activate MCP, command, hook, or
authentication settings from an extension manifest. Configure MCP separately
through MAIN's MCP settings.

## Verification by change

Choose the checks that cover the change. Run these commands from the repository root.

| Change | What to check |
| --- | --- |
| Native archive and resource handling | `cargo test --manifest-path src-tauri/Cargo.toml --lib skill_packages::tests` checks integrity, confinement, migration and duplicate imports. The separate live GitHub smoke test is opt-in. |
| Repository snapshots | Set `MAIN_TEST_SPRITE_FORGE_ARCHIVE` to the local repository ZIP and run `cargo test --manifest-path src-tauri/Cargo.toml --lib public_github_sprite_forge_smoke -- --ignored` to compare both import paths offline. Unset the variable to exercise the public GitHub download instead. |
| Package and Unity settings | `npx playwright test tests/e2e/skills-runtime.spec.ts tests/e2e/skill-package-updates.spec.ts tests/e2e/mcp-settings-scan.spec.ts` covers installation, source controls, retries and updates. |
| Registration, updates and scope | `node --test tests/node/global-skill-packages.test.mjs tests/node/github-skill-updates.test.mjs tests/node/agent-skills.test.mjs` checks registration identity, user preferences and catalog visibility. |
| Guidance under context pressure or resume | `node --test tests/node/runtime-skill-pressure.test.mjs tests/node/runtime-skill-guidance-replay.test.mjs` checks retained instructions and recovery. |
| Script access and image model binding | `node --test tests/node/runtime-chat-artifact.test.mjs tests/node/local-image-models.test.mjs` checks the tool surface and command environment. Run `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib local_models::tests` for the native scanner. |
| Image model selection and rescan | `npx playwright test tests/e2e/cloud-settings-model-select.spec.ts -g "local image model"` covers incomplete weights, refresh and the independent execution model selection. |
| Picker behavior | `npx playwright test tests/e2e/skill-picker.spec.ts` covers the picker. Verify the affected states and themes. |

Keep installation, actual use of instructions and the outcome of the user task
as separate claims. An engine test is relevant only when the task calls for
[engine behavior](UNITY_CLI_SKILL_WORKFLOW.md).
