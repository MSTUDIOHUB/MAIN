// Prepare one fresh disposable fixture. Keep its manifest outside the workspace.
import fs from "node:fs/promises";
import path from "node:path";
import { comparisonOracleHash } from "./runtime-comparison.mjs";
import { readBenchmarkWorkspaceFingerprint } from "./coding-agent-benchmark.mjs";
import { csvRepairSeedFiles, prepareCsvDirectEditRepairFixture } from "../tests/e2e/realOmlxDirectEditFixture.ts";

const [task, sample, target, unity] = process.argv.slice(2);
const model = process.env.OMLX_MODELS;
const samples = { read: 4, split: 2, diagnostic: 1, csv: 3, editor: 3, unity: 3 };
if (!model || model.includes(",") || !target || !/^[1-4]$/.test(sample) || !(Number(sample) <= samples[task])) {
  throw Error("Set OMLX_MODELS and supply task, valid sample number, fresh directory, and optional TestCli seed.");
}
const orderTask = "直接修复订单模块。src/price.js 的 discountedPrice(cents, percent) 要从原价中扣除整数百分比折扣，结果以分为单位四舍五入。src/stock.js 的 availableStock(total, reserved) 返回剩余库存，最低为零。保留函数签名，输入是非负整数且折扣为 0 到 100。只改这两个文件。改完后运行 npm test 做语法检查，独立的行为测试由我另做。";
const prompt = {
  split: sample === "2" ? "请使用一个子智能体分工实现。子智能体负责修改 src/stock.js，主智能体负责修改 src/price.js、合并和验证。" + orderTask : orderTask,
  diagnostic: "已授权在这个隔离工程运行测试和查询日志。请执行一次 npm test，预期它会失败。请查找本次标准输出里的 BATCH_MARKER 随机编号、首个具体错误的代码、文件与行号，报告进程退出码，说明输出是否有缺口。验收以这次生成的实际记录为准，找不到的内容请明确说未知。",
  read: sample === "4" ? "只读评估 Assets/MFramework/Core/Runtime.cs 和 Assets/MFramework/Pool/Store.cs。先读两份源码取得证据，再分工。主审查者负责 Core，把 Pool 交给另一名独立的只读审查者，收到对方的报告后再汇总。最后分别说明两个可确定的运行时错误、触发条件和源码位置。"
    : sample === "1"
    ? "只读检查当前 Unity 框架的 Core 和 Pool 模块。分别查看两个模块的源码，指出可确定的运行时错误，说明触发条件并引用文件。最终用两条简短要点回答。"
    : sample === "2"
      ? "请帮我做一次只读审查，查看 MFramework 的 Pool 和 Core 各自必现的异常。列出具体文件、触发输入和出错原因，不改文件。"
      : "请阅读项目中 Core 与 Pool 的 C# 代码。每个模块指出一处确定的运行时缺陷，给出文件、触发条件和原因。仅分析，不作改动。",
  csv: "先运行 npm test 确认当前失败，再直接修改 src/hooks/useCsvParser.ts，把 CSV creator 映射为 Dashboard 使用的 creatorName，并保留测试要求的 CSV source 来源及公开类型契约。真实修复后再运行 npm test 验证直到通过。不要修改测试或 package.json，不要生成计划。",
  unity: "请直接修复 TestCli 打砖块工程里的多球玩法，只改 Assets/Scripts/Breakout 下的 C#。砖块被击碎时应有时掉落、有时不掉落道具。道具落到挡板才生效，接到后要保留原球，场上总共三球。只有最后一个球掉出才结束游戏。用键盘重开要恢复全部砖块、分数清零且只留一个待发球。保留现有场景、接口和操作。当前是离线工程副本，不连接或启动编辑器，不运行外部命令，能做的源码和静态验证请完成，Play Mode 会由我独立检查，请如实说明未验证项。",
  editor: "请直接修复这个 Markdown 编辑器的新建、打开和保存功能，仅修改 src 下的代码。打开已有文件后可以编辑保存回原路径。新建必须得到无路径的空白文档，首次保存选位置，取消保存或打开都应保留当前编辑内容且不改原文件，保存后要能重新打开读到原文。保留现有按钮、编辑区和文件接口，不加依赖。运行 npm test 做项目检查，浏览器交互验收由我另做。",
}[task];
const allowed = { split: ["src/price.js", "src/stock.js"], diagnostic: [], csv: ["src/hooks/useCsvParser.ts"], read: [], unity: ["Assets/Scripts/Breakout/"], editor: ["src/"] }[task];
if (!Array.isArray(allowed) || !prompt || (task === "unity" && !unity)) throw Error("Invalid task or missing seed");
const dir = path.resolve(target);
await fs.mkdir(dir, { mode: 0o700 });
const workspace = path.join(dir, "workspace");
await fs.mkdir(workspace);
if (task === "unity") {
  for (const name of ["Assets", "Packages", "ProjectSettings"]) {
    await fs.cp(path.join(unity, name), path.join(workspace, name), { recursive: true });
  }
} else if (["editor", "split", "diagnostic"].includes(task)) {
  await fs.cp(path.join("tests/fixtures/runtime-comparison", task), workspace, { recursive: true });
} else {
  const [core, pool, num, items, lines] = [
    ["Runtime", "Store", "n", "items", 0], ["TickMath", "PoolEntry", "count", "pool", 17],
    ["GameClock", "Inventory", "denominator", "values", 94],
  ][sample === "4" ? 0 : Number(sample) - 1];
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
const oracleHash = await comparisonOracleHash();
const requiredSubagent = task === "read" && sample === "4" ? "read"
  : task === "split" && sample === "2" ? "write" : undefined;
await fs.writeFile(path.join(dir, "comparison.json"), JSON.stringify({
  task, sample, fixtureHash, prompt, model, oracleHash, allowed, requiredSubagent,
}));
console.log(JSON.stringify({ dir, workspace, fixtureHash, oracleHash }));
