# TestCli multiball comparison

This optional Play Mode comparison uses a specific TestCli scene. Keep the scene and case assumptions in this fixture. For script compilation alone, see [offline C# checks](../../../../docs/UNITY_CLI_SKILL_WORKFLOW.md).

After the agent finishes, copy `Breakout.Comparison.PlayModeTests.asmdef` and `MultiballAcceptance.cs` into `Assets/Tests/ComparisonOracle` in a disposable copy. Use the same files for each disposable Unity project. The fixture loads the shipped Breakout scene in the Editor and targets the existing ball, paddle, brick, score, and result contracts without referencing the implementation assembly.

```sh
unity test /absolute/path/to/TestCli --mode PlayMode \
  --filter TestCliComparison.MultiballAcceptance \
  --output /absolute/path/to/reports/playmode.xml
```

The four cases independently cover mixed drops, paddle pickup with exactly three balls and the original preserved, game over after the last ball, and keyboard restart. The fixture fixes the random seed, but checks mixed drops without estimating the drop rate. Physics performs the actual brick collision and pickup. The fixture positions the ball for repeatable hits and losses, and positions the paddle under the falling pickup. Use a fresh report path for each run. Confirm all four named cases from `MultiballAcceptance.cs` were discovered and passed. A missing, skipped or stale case leaves the comparison incomplete.
