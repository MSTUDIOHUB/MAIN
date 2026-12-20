# Unity script checks, Editor operations and Skill integration

## Start with the requested result

A Unity workspace can be inspected, edited and statically checked while its Editor
is closed. Pick the verification that establishes the user's requested outcome.

| Request | Evidence and implementation |
| --- | --- |
| Explain code or trace an assembly relationship | Read the relevant project files, definitions and references. No Editor connection or Skill installation is needed for a source explanation. |
| Modify C# scripts and check compilation | For ordinary script-only edits, MAIN prefers the installed .NET SDK's Roslyn compiler. See `src/lib/runtime-v2/csharpCompilation.ts`, `src/store/runtimeV2/executionCSharpCompilation.ts` and `src-tauri/src/unity_dotnet_compile.rs`. |
| Verify Editor compilation, changes to `.asmdef` or `.asmref`, shader import or Console state | Use evidence for the matching project and engine operation. Check `src/lib/runtime-v2/unityCompilation.ts` and `src-tauri/src/unity_editor.rs`. A changed assembly graph can invalidate generated IDE metadata for later script checks. |
| Verify gameplay | Use relevant Play Mode cases or the requested behavior checks. Match the project, source versions, filter, case names and fresh results. A screenshot verifies what was visible in that frame. |

An unavailable Editor only affects operations that need it. Continue independent
work in scope. Use the matching connected Editor or an authorized batch route
where supported. **Batch mode starts an Editor process.** Respect requests to
keep the Editor closed and identify any engine-specific checks left unverified.

## Console repairs and verification

Keep selected Skill references with the turn. Intake evaluates the user's
request separately so a Skill name cannot change a repair into a command.
The model can use the available project evidence in any order.

- A request to fix a reported C# compiler error can finish offline when
  Roslyn verifies the delivered source versions and covers the entire request.
  The result identifies static compilation and leaves Editor checks unrun.
- Resolving live Console errors needs evidence from the matching Editor.
  CLI and official MCP use the same Pipeline counters. A retained error can
  outlive the failure. Use a fresh, idle sample for the current error count.
  For a Pipeline compiler repair, verify the original failure, the project
  and file versions covered by the Editor check, and the post-check sample.
  Switching connectors is valid when the Editor identity and available
  session identifiers agree.
- Reuse verified observations. An older progress note cannot reopen a
  verified repair. Outstanding named changes, explicit commands, behavior
  checks and required Play Mode cases still need their own evidence.

## Offline C# compilation and repair

`src-tauri/src/unity_dotnet_project.rs` resolves the local C# projects, optional
`.slnx`, assembly ownership and references from the actual workspace. With the
required local DLLs and SDK present, the native checker runs `dotnet exec csc.dll`
on staged inputs. It does not evaluate MSBuild targets, run project analyzers or
source generators, execute the output DLL or restore missing packages. Missing
or ambiguous inputs yield an unavailable check. Report the missing prerequisite
and preserve any completed work.

For a stale Unity package cache hint, `unity_dotnet_packages.rs` checks the
current project resolution, package lock, manifest, package-relative DLL
path and managed assembly identity. The compiler may use a uniquely identified
replacement for this invocation only. It leaves generated project files intact.
When a generated project references a package missing from a readable lock,
the native receipt identifies the project, package, DLL and checked targets.
While that target remains in the build, adding another script cannot restore
the missing package. Recheck after dependency or project changes. Confirm
the intended dependencies in Package Manager and regenerate project files in
Unity. An unresolved assembly reference supplies no C# compiler verdict.

A comparable pre-edit compilation can distinguish existing diagnostics from new
ones. Only a result covering the changed source versions can verify the edit.
Use current diagnostics to guide the next read and repair. Existing errors in
additional files need an explicit compilation-repair goal and the applicable
write authority. Keep file limits and approved plan scope intact. Recheck changed
versions and run any separately required tests. See
`src/lib/runtime-v2/compilerRepairScope.ts` and `src/lib/runtime-v2/validationRetry.ts`.

### Focused tests

Run the relevant command from the repository root. The first runs the metadata
tests plus the normally ignored offline compiler test on a temporary project
with a real .NET SDK. The second exercises runtime decisions with recorded or
simulated results. Neither command starts Unity Editor.

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib unity_editor::dotnet_compile::tests -- --include-ignored
node --test tests/node/runtime-v2-automatic-validation.test.mjs tests/node/runtime-v2-unity-compilation-fallback.test.mjs tests/node/runtime-v2-unity-playmode-contract.test.mjs
```

To exercise the native tool bridge and restore the offline result in MAIN,
run the following from a POSIX shell with a local .NET SDK.

```sh
cargo build --locked --manifest-path src-tauri/Cargo.toml --example runtime_tool_bridge
MAIN_NATIVE_TOOL_BRIDGE_TEST=1 node --test tests/node/runtime-v2-offline-csharp.test.mjs
```

The [restart](../tests/fixtures/unity/testcli-restart/README.md) and
[multiball](../tests/fixtures/unity/testcli-multiball/README.md) fixtures are
optional, scenario-specific Play Mode tests. Their project names, paths and
expected cases belong to the fixtures. Run them only for those scenarios, on
disposable copies with permission to launch or use Unity.

## Unity integration in MAIN

System Settings → Unity integration separates Unity 6 from generic MCP
servers. The diagnostic buttons are optional. A project request can describe
an outcome without naming a Skill, running a manual scan or specifying a
tool sequence.

- `src/lib/workspaceUnity.ts` binds the current project to a verified Editor.
  With official MCP off, `src-tauri/src/unity_cli_catalog.rs` obtains the
  compact CLI catalog. The model can search the admitted snapshot with
  `tool_search` when `run_command` is available. Execution keeps its usual
  command and permission checks.
- The optional official MCP path uses `unity mcp --tool-groups` with the
  same Pipeline service. A successful listing supplies the Editor binding
  and grouped tools without a second CLI inventory. Concurrent readers of
  the same listing share in-flight work. A later Run observes fresh state.
  Calls with effects are never replayed by discovery.
- Skill previews use the task and workspace runtime to order metadata.
  The model can request relevant guidance and references with `load_skill`.
  Package policy and individual Skill metadata can require manual selection.

## When using the Unity CLI and Skills

The following CLI and distribution observations were recorded on 2026-10-22.
Check the currently installed package before relying on command names.

Unity's [Skills repository](https://github.com/Unity-Technologies/skills) recommends
installing Skills directly for agents without its platform-specific plugin.
The agent selects relevant instructions, then uses the
[CLI and project Pipeline package](https://docs.unity.com/en-us/unity-cli/unity-pipeline/unity-pipeline-package)
to operate a running Editor. Installing instructions alone does not install
the executable, Editor package, or a permission grant.

The [Pipeline Skill](https://github.com/Unity-Technologies/skills/blob/9d282100540601cfddc4bbd69f36a239d7a6f55c/skills/unity-pipeline/SKILL.md)
describes an incremental edit, compile, and test workflow. For bulk construction,
it recommends a project builder script executed through Pipeline. This avoids
encoding each scene operation as a separate discovery and execution round.
Command spellings and timeout units still require verification against the
installed package version.

## Observed distribution gap

The checked Skills repository commit
`9d282100540601cfddc4bbd69f36a239d7a6f55c` contains 34 Skills. The checked
[official plugin](https://github.com/Unity-Technologies/unity-agent-plugin/tree/d95425b6c0055e1473566476d90e116645999878)
contains 32. Its collection omits `unity-pipeline` and `project-auditor-fixes`.
MAIN imported all 32 entries in that plugin ZIP; this was not an extraction loss.

Installed Pipeline 0.9.0-exp.1 says its agent Skill moved from the package into
the repository root. The public CLI Skill still describes copying it from the
package. The public Pipeline Skill uses several older command names; the
installed 0.9 package exposes grouped names such as `script run` and
`editor set_auto_tick`. Do not describe the public Skill as a version-matched
0.9 command adapter or blindly reinstall the package to recover its missing file.

Use the instructions already available for the task. If a shared installation
is useful, [global packages](GLOBAL_SKILL_PACKAGES.md) preserve the imported
content and registration. Repository-local Skills can describe project-specific
conventions. Resolve version-dependent command details from the installed
package or focused discovery when they affect the next operation.

## MAIN boundaries

- Installation scope and execution authority are independent. Global Skills
  remain guidance; ordinary path, approval, source-version, and tool checks own
  effects.
- Skill bodies and references have independent versions. Every read receipt
  must identify its actual document and provide reusable address parameters.
  A resource continuation must retain its resource path; version mismatch never
  authorizes guessing another target.
- CLI results are tool evidence, not editable project source. A result that fits
  the Run's allocated window should remain complete. A larger result must state
  its exact partial range and original size. Parallel output shares one window.
- Receiving instructions, discovering commands, compiling code, advancing
  frames, and passing game interactions are distinct facts. A development run
  cannot use discovery receipts as proof that the requested game exists.
- Pressure selection must retain actually read Skill guidance separately from
  editable source evidence. Deduplicate exact document/version windows instead
  of expanding catalog bodies. If the shared input budget evicts guidance,
  disclose that its text is absent and preserve exact document-local reread
  targets and ranges. An evicted read must remain recoverable through the normal
  authorized tool path; a duplicate-read guard must not make that pointer unusable.
- Same-Run recovery uses the exact bounded Skill receipt in the canonical
  checkpoint, including its document revision and source range. A display prefix
  cannot reconstruct missing instructions. Restoring guidance does not restore
  a source lease, approval, or an old mutation request; pending Skill reads still
  pass through the ordinary tool execution and authorization path.
- Existing-file source leases and new-file creation are different preconditions.
  Reading project metadata does not select that file as an implementation
  target. Ordinary creation uses the advertised file tool and its path/existence
  checks; commands and Editor operations keep their own authorization checks.
  Model instructions must not apply an existing-file edit lease to all of these
  actions or imply that a new artifact needs nonexistent old source text.

## Historical investigation notes

These runs explain why source visibility and Skill context are tracked separately.
Their window sizes and discovery counts are observations, not runtime thresholds.

R21 demonstrated excessive up-front discovery and four document-target/version
mistakes before cancellation, with no game mutation. A separate production
function regression demonstrated fixed 12,000-character clipping of JSON that
fit the Run's 64,000-character window. Those are separate evidence classes:
the saved R21 UI projections do not reconstruct its complete raw CLI stdout,
so the clipping regression does not prove the cause of every R21 query.

R26 loaded both CLI and Pipeline guidance successfully. At its first pressure
boundary, the production decision selector retained one source read and the
latest four shell results but dropped all ten Skill receipts, including the
bulk-builder section. This was confirmed by call-identity selection replay and
matching 30-to-10 message telemetry, not a reconstruction of the missing full
outbound HTTP body. The operator canceled at a pending discovery approval;
no game was implemented or accepted. Loss of guidance is a confirmed harness
defect, but it does not establish that every preceding discovery call was caused
by compression.

R27 verified that the first real pressure boundary retained all ten loaded
Skill windows, including the bulk-builder section. It still performed extensive
capability discovery before any artifact mutation. Inspection identified an
instruction/executor mismatch: ordinary Execute guidance said to use only
visible source for a mutation or validation, while the executor allows ordinary
new-file creation without an existing-source lease. This mismatch is a concrete
contract defect; it does not prove the cause of every model query. The operator
canceled the last in-flight request after 196 ms to audit an approval setting
change, later confirmed as the user's action. Its next decision was not observed,
so this is not evidence of a natural infinite loop or failed game conclusion.
