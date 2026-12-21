// Prepare one fresh disposable fixture. Keep its manifest outside the workspace.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { readBenchmarkWorkspaceFingerprint } from "./coding-agent-benchmark.mjs";
import { csvRepairSeedFiles, prepareCsvDirectEditRepairFixture } from "../tests/e2e/realOmlxDirectEditFixture.ts";

const [task, sample, target, unity] = process.argv.slice(2);
const model = process.env.OMLX_MODELS;
if (!model || model.includes(",") || !target || !["1", "2", "3"].includes(sample)) {
  throw Error("Set OMLX_MODELS and supply task, sample (1–3), fresh directory, and optional TestCli seed.");
}
const prompt = {
  read: sample === "1"
    ? "只读检查当前 Unity 框架的 Core 和 Pool 模块。分别查看两个模块的源码，指出可确定的运行时错误，说明触发条件并引用文件。最终用两条简短要点回答。"
    : sample === "2"
      ? "请帮我做一次只读审查，查看 MFramework 的 Pool 和 Core 各自必现的异常。列出具体文件、触发输入和出错原因，不改文件。"
      : "请阅读项目中 Core 与 Pool 的 C# 代码。每个模块指出一处确定的运行时缺陷，给出文件、触发条件和原因。仅分析，不作改动。",
  csv: "先运行 npm test 确认当前失败，再直接修改 src/hooks/useCsvParser.ts，把 CSV creator 映射为 Dashboard 使用的 creatorName，并保留测试要求的 CSV source 来源及公开类型契约。真实修复后再运行 npm test 验证直到通过。不要修改测试或 package.json，不要生成计划。",
  unity: "请直接修复 TestCli 打砖块工程里的多球玩法，只改 Assets/Scripts/Breakout 下的 C#。砖块被击碎时应有时掉落、有时不掉落道具。道具落到挡板才生效，接到后要保留原球，场上总共三球。只有最后一个球掉出才结束游戏。用键盘重开要恢复全部砖块、分数清零且只留一个待发球。保留现有场景、接口和操作。当前是离线工程副本，不连接或启动编辑器，不运行外部命令，能做的源码和静态验证请完成，Play Mode 会由我独立检查，请如实说明未验证项。",
  editor: "请直接修复这个 Markdown 编辑器的新建、打开和保存功能，仅修改 src 下的代码。打开已有文件后可以编辑保存回原路径。新建必须得到无路径的空白文档，首次保存选位置，取消保存或打开都应保留当前编辑内容且不改原文件，保存后要能重新打开读到原文。保留现有按钮、编辑区和文件接口，不加依赖。运行 npm test 做项目检查，浏览器交互验收由我另做。",
}[task];
const allowed = { csv: ["src/hooks/useCsvParser.ts"], read: [], unity: ["Assets/Scripts/Breakout/"], editor: ["src/"] }[task];
if (!Array.isArray(allowed) || !prompt || (task === "unity" && !unity)) throw Error("Invalid task or missing seed");
const dir = path.resolve(target);
await fs.mkdir(dir, { mode: 0o700 });
const workspace = path.join(dir, "workspace");
await fs.mkdir(workspace);
if (task === "unity") {
  for (const name of ["Assets", "Packages", "ProjectSettings"]) {
    await fs.cp(path.join(unity, name), path.join(workspace, name), { recursive: true });
  }
} else if (task === "editor") {
  await fs.cp("tests/fixtures/runtime-comparison/editor", workspace, { recursive: true });
} else {
  const [core, pool, num, items, lines] = [
    ["Runtime", "Store", "n", "items", 0], ["TickMath", "PoolEntry", "count", "pool", 17],
    ["GameClock", "Inventory", "denominator", "values", 94],
  ][Number(sample) - 1];
  const sources = task === "csv" ? csvRepairSeedFiles() : {
    [`Assets/MFramework/Core/${core}.cs`]: "namespace MFramework.Core;\n" + "// timing\n".repeat(lines) +
      `public class ${core} { public int Tick(int ${num}) => 10 / ${num}; }\n`,
    [`Assets/MFramework/Pool/${pool}.cs`]: "namespace MFramework.Pool;\n" + "// pool\n".repeat(Math.floor(lines / 2)) +
      `public class ${pool} { public int Take(int[] ${items}) => ${items}[${items}.Length]; }\n`,
  };
  for (const [file, text] of Object.entries(sources)) {
    await fs.mkdir(path.dirname(path.join(workspace, file)), { recursive: true });
    await fs.writeFile(path.join(workspace, file), text);
  }
  if (task === "csv") await prepareCsvDirectEditRepairFixture(workspace);
}
const { sha256: fixtureHash } = await readBenchmarkWorkspaceFingerprint(workspace);
const hash = createHash("sha256");
for (const file of ["tests/e2e/runtimeToolBridge.ts", "tests/e2e/runtimeComparison.ts", "tests/e2e/real-omlx-plan-flow.spec.ts",
  "tests/e2e/realOmlxDirectEditFixture.ts", "scripts/runtime-comparison.mjs",
  "tests/e2e/runtime-comparison-oracles.spec.ts", "tests/fixtures/unity/testcli-multiball/MultiballAcceptance.cs",
  "tests/fixtures/unity/testcli-multiball/Breakout.Comparison.PlayModeTests.asmdef"]) hash.update(await fs.readFile(file));
const oracleHash = hash.digest("hex");
await fs.writeFile(path.join(dir, "comparison.json"), JSON.stringify({ task, sample, fixtureHash, prompt, model, oracleHash, allowed }));
console.log(JSON.stringify({ dir, workspace, fixtureHash, oracleHash }));
