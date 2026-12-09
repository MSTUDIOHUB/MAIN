# TestCli multiball comparison

Copy the two fixture files into `Assets/Tests/ComparisonOracle` after the agent under test finishes. Use the same files for each disposable Unity project. The fixture loads the shipped Breakout scene in the Editor and targets the existing ball, paddle, brick, score, and result contracts without referencing the implementation assembly.

```sh
unity test /absolute/path/to/TestCli --mode PlayMode \
  --filter TestCliComparison.MultiballAcceptance \
  --output /absolute/path/to/reports/playmode.xml
```

The four cases independently cover mixed drops, paddle pickup with exactly three balls and the original preserved, game over after the last ball, and keyboard restart. The fixture fixes the random seed, but checks mixed drops without estimating the drop rate. Physics performs the actual brick collision and pickup. The fixture positions the ball for repeatable hits and losses, and positions the paddle under the falling pickup. Use one report path per project and verify all four cases were discovered.
