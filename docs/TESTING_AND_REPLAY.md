# MAIN 测试、Trace 与 Replay

## 从问题选择验证路径

先找出行为第一次偏离用户要求的位置。用能暴露它的最小用例验证修改，再根据影响范围检查相邻路径。下表是从仓库根目录运行的示例，按问题选用。

| 要回答的问题 | 从哪里看 | 可以先跑什么 |
| --- | --- | --- |
| 任务为何过早结束、反复读文件或失去结论 | `src/lib/runtime-v2/` 的事件与阶段决策、`src/store/runtimeV2/` 的请求和回执 | `node --test tests/node/runtime-v2-direct-progress.test.mjs tests/node/runtime-v2-provider-conclusion-recovery.test.mjs` |
| 修复后有没有验证最新改动 | 对照每次修改的文件版本、失败命令及重跑结果，区分工具不可用和测试失败 | `node --test tests/node/runtime-v2-automatic-validation.test.mjs tests/node/project-validation-options.test.mjs` |
| 冷恢复、队列或取消是否串到别的回合 | [生命周期](RUNTIME_LIFECYCLE.md)和[会话持久化](SESSION_PERSISTENCE.md) | `node --test tests/node/session-runtime-restore.test.mjs tests/node/runtime-v2-cross-turn-and-resilience.test.mjs` |
| 聊天里看到的进度是否符合真实执行 | 对照当前回合的事件、Capsule、模型说明、最终回复及复制内容，检查会话恢复和受影响主题 | `MAIN_FROZEN_RUNTIME_E2E=1 npx playwright test tests/e2e/{capsule-live-activity,diff-reload-summary}.spec.ts` |
| 不启动 Unity Editor 能否检出脚本错误 | [Unity 验证路径](UNITY_CLI_SKILL_WORKFLOW.md)中的独立 Roslyn 编译测试 | `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib unity_editor::dotnet_compile::tests -- --include-ignored`，需要本机 .NET SDK |
| 临时测试是否越权、残留或冒充项目验收 | 查看版本绑定、重试输入、命令批准、进程树回收、恢复和局部输出断言 | `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib isolated_test::`，以及 `node --test tests/node/{shell-auto-approval,isolated-test-retry,runtime-v2-automatic-validation}.test.mjs` |
| 编译受阻时的交付与反馈 | 回放包含子任务采纳、未完成修改和不同连接状态的事件 | `node --test tests/node/{runtime-v2-compiler-handoff,workspace-mcp,capsule-model-feedback}.test.mjs` |

同一入口应能覆盖“有进展就继续”和“证据齐全就交付”两面。验收任务结果、权限、文件版本和最终状态，给模型保留不同工具顺序、轮数和表述的空间。只有在验证某个协议、边界或特定预算本身时，才把对应的固定序列、数字或提示文本当成断言。

### 生产回合排查

- `node scripts/analyze-agent-runtime-log.mjs /path/to/main-debug.log` 输出本地诊断摘要。省略参数时按 macOS 默认日志路径读取。优先按 Session、Turn、Run 和命令标识定位，分享前脱敏，保留原始记录。
- [执行证据回放](../scripts/replay-execution-evidence.mjs)用 `node scripts/replay-execution-evidence.mjs --run RUN_ID` 读取本机日志和会话库，也可指定 `--log FILE --db FILE`。需要支持 `node:sqlite` 的 Node.js。原始检查点通过校验后，在内存中按原调用、原生退出结果和文件版本重放到第一次 `awaiting_verification`。两条分支使用同一份原始答复，分别测试原回执和新调度器可确认的文件检查。针对误拦复现，加 `--verify` 会断言原答复曾被拦下且重判后原文可正常交付。运行过程不调用模型、不执行项目命令、不写会话。恢复计数反映固定历史上的判定变化，不能推算实际省时。
- `isolatedTests` 按实际结束回执统计局部测试、输入复用、故障类型和清理情况。旧日志可能缺少诊断。用同一命令的源码复制清单、临时文件、进程输出和 `expected_stdout` 核实覆盖范围。进程退出码为零只能确认进程状态，日志打印的用例数不计入工程验收。
- 核对同一 Run 的持久化事件、实际发给模型的上下文、工具回执和界面投影。模型提到某一步、清单勾选、一次文件写入都不能证明验收已过。复现停滞时，分别检查新证据、有效修复、剩余目标和不可执行的前提。检查已结束的 Turn 只有一条归属正确的可见结论。
- 旧故障可使用最小化的事件记录验证恢复，另用不同路径、文件名或输入做对照。把问题修在负责决策、授权、工具执行或展示的对应位置。特定项目的样本留在夹具中。

下文的 Trace、Golden 和 Eval 用于 Rust 测试设施。排查桌面应用的 TypeScript 回合时先看上述生产证据，无需先生成 Rust Trace。

## Rust Harness 的职责

Rust Harness 提供确定性执行、Trace、Replay、Golden 比较与 Eval，并复用生产 Rust 边界的 `PermissionGuard`。实现位于 `src-tauri/src/harness/tracing.rs`、`src-tauri/src/runtime/`、`src-tauri/src/mcp/` 和 `src-tauri/src/eval/`。生产意图与 Agent 循环由 TypeScript 管理，命令权限仍由[受信任执行边界](TRUSTED_EXECUTION.md)校验。

## Trace schema v3

Workspace Trace 默认写入：

```text
.MAIN/traces/
```

文件名包含 task、全局递增 sequence、step 和 attempt；使用 `create_new`，同一 step 的重试不会覆盖先前记录。

`TraceRecord` 记录：

- `schemaVersion`、`runId`、`sequence`、`attempt`、task/step/event 身份；
- tool call 及 input/output SHA-256 digest；
- stdout、stderr、原始 `structuredOutput`、exit code、timeout；
- stdout/stderr 独立 truncation；
- 显式 `success` 与 `resultKind`；
- verification、latency、events 和结构化 metadata。

schema v3 新记录必须带执行级 `runId`；缺少 `runId` 只是旧 Trace 的读取兼容形态。MCP `inputDigest` 是 canonical JSON `{tool, arguments}` 的 SHA-256，`outputDigest` 是 canonical JSON `{content, stdout, stderr}` 的 SHA-256；canonical JSON 递归排序 object key，因此键插入顺序不会制造假差异，而结构化 content 的改变不会被文本流掩盖。

schema v1 只能从结构化 metadata 或明确 verification 标签恢复 success / `resultKind`；空 stderr 永远不能推断成功。显式结构化 `resultKind` 优先于与它矛盾的布尔 success，不能把 `success=true, resultKind=error` 读成任务成功。v1/v2 仍可读，但只有 v3 structured MCP Trace 具备完整的 content/digest 完整性校验。

## Run 结论记录

`RuntimeLoop` 的每条语义退出路径都必须先持久化且只持久化一条结论记录，再发布对应 Runtime event：

- `stepId = "__run_conclusion__"`；
- `eventName = "task_completed"`；
- `runId` 与该次执行的所有 tool Trace 相同；
- `resultKind = success | partial | blocked | error | canceled`；
- 结论记录的 `success=true` 表示“结论已成功发布”，任务结果由 `resultKind` 表示。

每次 RuntimeLoop 执行生成新的高熵 `runId`，该次所有 Runtime event payload 也必须带同一 `runId`。成功终端 step、planner 无步骤、planner 在非终端步骤后耗尽、task 身份错配和 retry 耗尽都必须经过这个唯一收口。Harness 基础设施本身无法写 Trace 等 I/O 错误是接口错误，不得伪造一条已持久化的任务结论。

## Replay

`TraceRecorder::replay(taskId)` 按 `(sequence, attempt, stepId)` 排序恢复该逻辑 task 的全部历史；它可能包含多个 Run。任意单次执行的 Replay 和比较必须用 `replay_run(taskId, runId)` 隔离，不能把同 task 的旧执行混入。`load_exact()` 用 task-global sequence 定位唯一记录，`load()` 只用于取某 step 的最新尝试。

### MCP 精确回放

新 MCP Trace 必须通过下列一种身份精确回放：

- `sequence`：在 `taskId` 内用 `load_exact()` 选择唯一不可变记录；
- `runId`：在该 Run 内选择指定 `stepId` 的最新 attempt。

`sequence` 和 `runId` 都缺失时，只允许查找 `runId=null` 的 legacy unscoped Trace；不得对新 Trace 使用跨 Run 的“最新 step”查询。新 MCP 执行用 `record_with_sequence()` 原子获得实际分配的 sequence，调用方不得在写入后再用 latest 查询“猜”刚才的记录。

Task Graph 的 run identity 必须是 graph 级，不是 node 级：`McpTaskGraphRunner::new()` 生成一个稳定 `graph_run_id`，`with_run_id()` 可接收调用方身份，所有 node Trace 共用该值。`TaskGraphExecution.runId` 把它返回给调用方，因此整张 graph 可用一个 `(taskId, runId)` 做 run-scoped Replay 和 Golden；不得为每个 node 随机生成不相关的 Run。

回放前必须同时验证 call / replay reference / record 的 task、step、tool、`eventName=tool_called`、可选 sequence/runId，以及 v3 的 input/output digest 和 `tool_result` 事件。任一身份或 digest 不匹配都必须拒绝，不能降级为宽松回放。

成功回放复用记录中的显式 success、`resultKind`、stdout/stderr 和原始 structured `content`，不用 replay metadata 覆盖工具结果；返回值同时标注 `runId`、`traceSequence` 和 `replayed=true`。一个 stdout/stderr 都为空的失败记录仍必须 replay 为失败，不能因为“没有错误文本”变成成功。

unknown tool、参数/执行错误和权限拒绝都是 `success=false` 的结构化操作结果，仍必须持久化 Trace；权限拒绝的操作 `resultKind=blocked`。只有 Trace 持久化/读取错误或回放身份完整性失败才从 MCP 接口返回 `Err`。这些都是 Harness / operation 边界，不会创建应用级 `run.failed`。

`runRuntimeHarness()` / `run_runtime_harness` 接收固定 steps、验证命令、重试和超时设置，返回 Run 结论、Context、Trace 与 Runtime events。该接口用于 conformance，不是生产模型流量入口。

## Golden Trace

Golden schema v2 只比较稳定语义字段：顺序、尝试、step/event/tool、digests、success、`resultKind`、exit/timeout/truncation、verification 与 events。延迟和原始路径等易变字段不进入 Golden record。`runId` 是选择执行的键，本身具有易变性，因此不进入 Golden 比较字段。

- `golden_run()` 先按 `(taskId, runId)` 过滤，再把 task-global sequence 归一化为从 1 开始的 run-local 顺序。
- 新回归优先使用 `write_golden_run()` 和 `compare_golden_run()`；task 级 `write_golden()` / `compare_golden()` 保留用于全历史或兼容场景。
- 只有产品契约明确变化时才更新 Golden；不能为让失败测试变绿而覆盖期望。

## Eval 夹具

Eval 夹具位于：

```text
benchmark/bugfix/
benchmark/refactor/
benchmark/planning/
benchmark/long_horizon/
```

schema v1 夹具包含原始 trace 和 expectations，而不是调用方预先算好的指标。Eval 从 trace 派生：最终 `resultKind`、严格 event order、required tools、retry budget、tool-call budget、latency 和 case failures。其中：

- 每条 `tool_called` 都必须有非空 `stepId` 和 `toolCall`；
- `allowedTools` 是必填的精确白名单，无工具 case 也必须显式写 `[]`；
- attempt 属于 `stepId` 而不是工具名，同一 step 必须从 1 连续递增，且不能在重试中换 `toolCall`；
- retry 指标按各 step 最终 attempt 的 `attempt - 1` 求和；
- 每个 fixture 必须恰有一条位于末尾的 `task_completed`，它的 `success=true` 只确认结论已发布。

CLI：

```bash
cargo run --manifest-path src-tauri/Cargo.toml --bin main -- eval
```

所有 case 通过时退出 0；任何语义失败、解析错误或报告序列化错误退出 1；用法错误退出 2。Tauri 侧也通过 `run_eval_harness` 暴露同一评估器。

这类静态 JSON trace + expectations 只能证明夹具的结构与 Eval 规则，不能证明当前 `RuntimeLoop` 真的会产生同样的事件和结论。运行时门禁必须使用固定 request 实际驱动 `runRuntimeHarness()` / `run_runtime_harness`，然后将该 `runId` 的 run-scoped Golden 与独立审核的期望值比较。当前的真实 conformance 门禁是 `src-tauri/src/runtime/harness_runner.rs` 中的 `workspace_harness_runs_traces_and_replays_steps`：它执行固定 `printf` request，并与独立手写的 expected Golden 比较。不能在测试里用当次 actual 现场生成 expected，那会把回归变成自比较。

## 按变更范围扩展验证

- **前端与运行时**　`npm run lint` 执行 TypeScript 检查，`npm run build` 检查并打包前端，`npm run test:workflow-assets` 执行 `tests/node/*.test.mjs`。查看跳过项，明确哪些需要真实工具或外部夹具。
- **Rust**　先用 `cargo test --manifest-path src-tauri/Cargo.toml --lib <筛选词>` 检查相关边界。涉及共享接口或多个模块时，可扩大到全部库测试、`cargo check --all-targets --manifest-path src-tauri/Cargo.toml` 及 `cargo fmt --check --manifest-path src-tauri/Cargo.toml`。单独选择确需执行的忽略测试，其中有些会启动 Editor 或访问网络。
- **跨语言工具链**　需要验证原生失败回执和恢复时，先构建 `cargo build --locked --manifest-path src-tauri/Cargo.toml --example runtime_tool_bridge`，再运行 `MAIN_NATIVE_TOOL_BRIDGE_TEST=1 node --test tests/node/runtime-v2-structured-tool-outcome.test.mjs`。测试开关只属于测试进程。
- **前端交互**　Playwright 默认使用 `127.0.0.1:4173`。复用服务前确认它指向本次检出。代码替换了 IPC 的用例只能说明模拟路径通过。涉及安装包、真实模型或引擎的结论，另查对应环境下的实际结果。
- **真实模型**　针对 oMLX 的 `npm run test:e2e:real-omlx-plan` 与 `npm run test:e2e:real-omlx-chat` 使用专用脚本核对已加载模型。先核对具体用例和其外部访问范围，涉及写入时使用隔离副本。指定 `REAL_OMLX_WORKSPACE` 时传入预先准备好的非空副本。记录实际模型、运行条件及是否核查了任务结果。结构测试通过本身不足以声称任务语义或性能达标。

### 运行时改动的独立对照

[本地对照夹具](../tests/fixtures/runtime-comparison/README.md)说明了如何在相同权限、模型、初始文件和时限下重建两组测试。只对测试树中的样本和会话计数。只读任务要核对答案与源文件，修改任务要独立检查交付物，Unity 要核对新生成的 Play Mode 报告。保留超时、用户等待和未通过的样本。模型自报成功、工具命令正常退出和编译通过都不能替代行为检查。

[进程中断测试](../tests/node/runtime-v3-interruption.test.mjs)分别切在排程后、写入后和回执提交后。启用 `MAIN_NATIVE_TOOL_BRIDGE_TEST=1` 时，[失败日志用例](../tests/node/runtime-v3-command-diagnostics.test.mjs)还会跨进程检查采集、保存、权限和读取。[输入超限用例](../tests/node/runtime-v3-input-recovery.test.mjs)在本地模拟接入协议和拒绝响应，不消耗云端额度。

### 仅在对照模型或缓存行为时核对 oMLX 状态

普通功能验证可复用已加载模型，无需卸载模型、清空日志或清理缓存。核对 `/v1/models/status` 中实际加载的模型及加载中状态，`/v1/models` 只提供可用列表。专用脚本依赖唯一已加载的目标模型。环境不符时记录未覆盖的真实模型路径，其他回归可以继续。

冷启动对照需单独取得用户授权，并先确认 `active_requests=0`、`waiting_requests=0`。记录目标模型、前缀命中率、索引块数及适用的分片数量和字节数。区分 Responses API 的 `response-state` 续接数据、调度器内存中的热缓存和 SSD 分片里的前缀缓存。在支持的管理接口确认模型已卸载且未在加载后，才可按授权通过认证管理接口处理缓存。完整冷启动结论需要核实内存状态、SSD 前缀分片为空和目标模型单独重新加载。无法核实时注明限制，保留用户数据，避免按目录或通配符删除缓存、会话状态或模型文件。

回放前核对适配器是否保留 `read_file_window` 的 `contentVersion`、完整的语法检查语义和事件记录的还原过程。模拟层丢失版本或读取旧快照时应修复该层，保留生产写入校验。

### 仅在核查 macOS 安装版时使用

`node scripts/verify-install-native-app.mjs` **会替换已安装的 MAIN.app**。仅在安装属于本次任务时执行，并先退出 MAIN。脚本构建本机测试包，验证前端及 Brotli 资产已嵌入可执行文件，执行 ad-hoc 签名并验签。旧包备份至 `~/Library/Application Support/MAIN/App Backups/<timestamp>/`，新包经暂存后整包替换。脚本不调整版本、不启动应用。

已有成功 manifest 时，可用 `node scripts/verify-install-native-app.mjs --verify-only` 只读核对源码指纹、嵌入资产、签名和构建包与安装包的文件树哈希。默认 manifest 为 `test-results/native-app-install/build-manifest.json`，可用 `--manifest` 指定另一个路径。构建时若源文件变更，安装会中止。

本地 ad-hoc 测试包若出现旧签名要求不匹配或 Documents 目录读取受阻，可通过 MAIN 的“新项目”选择器重新选择已授权的目录，再检查实际读取结果和取消行为。安装脚本不修改 TCC 或授予完全磁盘访问权限。正式分发见[桌面打包与公开发布指南](Release_Guide_ZH.md)。
