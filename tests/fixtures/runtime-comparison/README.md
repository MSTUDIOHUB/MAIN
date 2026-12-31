# Runtime 本地对照

在两个隔离工作树中使用相同的评测文件。每版分别安装锁定依赖、构建前端和本地 `runtime_tool_bridge`，一次只启动一个测试。对照版只同步评测脚本、测试和样本。保留生成目录及检查结果，不向仓库提交其中的会话和日志。

下面的示例使用 Node 26，要求本机回环地址上的 oMLX 仅加载一个指定模型。先检查空闲与缓存状态。用 `prepare-runtime-comparison.mjs` 一次性生成相同种子，复制到每轮新目录，确保其中的 TypeScript 检查使用同一编译器路径。`read` 的样本 1 至 3 会改变文件名、行数和问题，样本 4 明确要求只读分工。`csv`、`editor`、`unity` 采用样本 1 至 3。Unity 需要额外传入独立 TestCli 种子目录。`diagnostic` 的样本 1 要求报告一次预期失败命令的本次随机标识、首个错误、退出码及缺口。`split` 的样本 1 允许自主决定分工，样本 2 明确分配两个文件。

```sh
export OMLX_MODELS='<唯一已加载模型>'
export OMLX_ENDPOINT=http://127.0.0.1:8000/v1
root=$(mktemp -d)
root=$(cd "$root" && pwd -P)
node scripts/prepare-runtime-comparison.mjs csv 1 "$root/seed"
cp -R "$root/seed" "$root/run"
export REAL_OMLX_WORKSPACE="$root/run/workspace"
export REAL_OMLX_SESSION_STORE_PATH="$root/run/session.db"
export MAIN_SKILL_APP_DATA="$root/run/skills"
export REAL_OMLX_COMPARISON=1 REAL_OMLX_TEST_GREP='isolated runtime comparison'
export REAL_OMLX_FIXTURE=csv REAL_OMLX_EXECUTION_TIMEOUT_MS=480000
node scripts/run-real-omlx-plan-e2e.mjs
```

比较协议固定本地模式、32768 输入配置和工作区写入与 shell 测试授权。只接受回环模型流。仅在自己检查过的、无敏感文件的副本中运行。测试桥不会替代操作系统沙箱。Unity 使用 `REAL_OMLX_FIXTURE=unity`，脚本修改和 Play Mode 验收分开。每轮保留版本、二进制摘要、唯一加载模型和缓存状态。预热未控制时不能宣称冷启动提速。

- `measurement.json` 的 CSV 验收由项目外的行为和类型检查得出。其他任务的 `acceptance` 初始保持未知。将独立结论写入另存的报告，保留原始文件。只读逐条核对实际文件、除数为零、非空数组也会访问长度下标两处错误及文件摘要。
- 编辑器在 Chromium 操作真实页面。仅桌面文件选择与桥接接口由测试提供，实际读写临时文件。设置 `RUNTIME_EDITOR_WORKSPACE` 后运行 `PLAYWRIGHT_SKIP_WEB_SERVER=1 npx playwright test runtime-comparison-oracles.spec.ts -g "check the submitted"`。
- Unity 按 [多球验收方法](../unity/testcli-multiball/README.md) 在新副本运行。保留 CLI 退出码。在命令前记录毫秒时间戳 `RUNTIME_UNITY_STARTED_MS`，将本次唯一 XML 路径传入 `RUNTIME_UNITY_XML`。用同一 Playwright 文件的 `-g "check fresh Play Mode"` 核对。崩溃和缺失结果需单列。
- `node scripts/runtime-comparison.mjs baseline.json candidate.json` 只对条件吻合、验收通过且有可比用量的两次记录计算差值。耗时各列允许重叠，不能相加。独立界面等待没有直接测量时保持未知。

### 整任务对照

输入两份独立评测的单任务 JSON，分别包含测试条件、验收结论和测量值。原始日志需先整理成评测记录。以下命令分别生成结构化结果和便于审阅的表格。

```sh
node scripts/runtime-comparison.mjs --task baseline.json candidate.json
node scripts/runtime-comparison.mjs --task --markdown baseline.json candidate.json
```

- `comparable` 表示测试条件可比。同一产品需对齐任务、模型、端点、样本内容、提示、配置、验收程序和超时。检查 `missingConditions` 和 `mismatch`。不可比时退出码为 1，退出码为 0 仍要查看验收结论。
- `bothPassed` 表示两份独立验收均通过。条件可比且双方通过时才计算耗时等差值。
- 用量差值还要求 `cacheComparable`。核对双方输入、缓存输入和未缓存输入的数据，排除覆盖不完整的记录。双方的 `usage.isolated` 需为真，`cacheMode` 需非空且相同。缺失的指标保留为空。
- `--markdown` 仅用于 `--task`，`--task` 和 `--collaboration` 不能合用。字段和算例见[对照脚本](../../../scripts/runtime-comparison.mjs)与[测试](../../node/runtime-comparison.test.mjs)。

### 协作开关对照

在同一个固定版本、同一初始工程上分别设置 `REAL_OMLX_PREFER_SUBAGENTS=0` 和 `REAL_OMLX_PREFER_SUBAGENTS=1`，只改变输入框内的协作偏好。关闭时默认保持原有行为。两轮分别完成独立验收后，用 `node scripts/runtime-comparison.mjs --collaboration off.json on.json` 核对。改变问题或明确要求派工的样本须单列。

报告里的 `offered` 表示工具清单提供过派工能力，`scheduled` 计入实际任务，`delivered` 只计已交给主任务的结果，`applied` 需要主任务实际采用的事件。同一个任务多次引用只计一次。证据数排除从父任务继承的记录。请求重叠时间按至少两个 HTTP 请求同时在途的区间计算，服务端也可能排队。总耗时、用量与交付物需要单独比较。

明确分工的样本须确认同一个子任务已交付并被采用。人工逐条核对答复、主任务写回和验收回执，在另存的报告中记录 `answerAccurate`。此类样本需要该值及独立验收 `acceptance` 均为真，同时满足范围、采用和正常结束等要求。

订单修复先审阅交付物，再在隔离副本中独立验证价格的 101,101 组输入和库存的 40,401 组输入，两项错误数都应为零。

```sh
node --permission --allow-fs-read="$REAL_OMLX_WORKSPACE" \
  --allow-fs-read="$PWD/scripts/check-runtime-split.mjs" \
  scripts/check-runtime-split.mjs "$REAL_OMLX_WORKSPACE"
```
