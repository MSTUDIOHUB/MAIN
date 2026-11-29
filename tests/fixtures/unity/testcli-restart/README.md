# TestCli restart regression fixture

Use a disposable copy of TestCli with its existing `Assets`, `Packages`, and `ProjectSettings` directories. Copy the two fixture files into `Assets/Tests/PlayMode`. Add `com.unity.inputsystem` to the `testables` array in the copy's package manifest, and enable Domain Reload for the copy's Play Mode. The fixture uses Unity 6000.6.5f1 and Input System 1.20.0.

Create `.main-unity-disposable` at the copy's root with the text `isolated test workspace`. From MAIN, run the managed test with the copy closed, then run it again with the copy open and ready in its own Pipeline Editor. Set `MAIN_FIXTURE_EDITOR_ROUTE` to `closed` or `connected` for the corresponding run.

```sh
MAIN_DISPOSABLE_UNITY_FIXTURE=/absolute/path/to/disposable-copy \
  MAIN_FIXTURE_EDITOR_ROUTE=closed \
  cargo test --manifest-path src-tauri/Cargo.toml --lib \
  managed_playmode_checks_exact_testcli_restart_cases -- --ignored
```

The two cases use the game's current `Bootstrap` and drive virtual mouse and keyboard devices through the actual Unity player loop. Each asserts the game starts from Game Over with a nonzero score and a missing brick. It then checks the panel, score, brick count, idle ball, and `Ready` state.
