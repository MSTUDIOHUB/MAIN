# MAIN 测试、Trace 与 Replay

## 从问题选择验证路径

先找出行为第一次偏离用户要求的位置。用能暴露它的最小用例验证修改，再根据影响范围检查相邻路径。下表是从仓库根目录运行的示例，按问题选用。

| 要回答的问题 | 从哪里看 | 可以先跑什么 |
| --- | --- | --- |
| Runtime 目录和接口是否保持兼容 | [内核与适配层](ARCHITECTURE.md#如何识别运行时与协议版本)、旧会话接纳标记、事件版本和检查点摘要 | `node --test tests/node/runtime-boundaries.test.mjs tests/node/runtime-checkpoint-diagnostics.test.mjs` |
| 任务为何过早结束、反复读文件或失去结论 | `src/lib/runtime/` 的事件与阶段决策、`src/store/runtime/` 的请求和回执 | `node --test tests/node/runtime-direct-progress.test.mjs tests/node/runtime-provider-conclusion-recovery.test.mjs` |
| 修复后有没有验证最新改动 | 对照每次修改的文件版本、失败命令及重跑结果，区分工具不可用和测试失败 | `node --test tests/node/runtime-automatic-validation.test.mjs tests/node/project-validation-options.test.mjs` |
| 冷恢复、队列或取消是否串到别的回合 | [生命周期](RUNTIME_LIFECYCLE.md)和[会话持久化](SESSION_PERSISTENCE.md) | `node --test tests/node/session-runtime-restore.test.mjs tests/node/runtime-cross-turn-and-resilience.test.mjs` |
| 聊天里看到的进度是否符合真实执行 | 对照当前回合的事件、Capsule、模型说明、最终回复及复制内容，检查会话恢复和受影响主题 | `MAIN_FROZEN_RUNTIME_E2E=1 npx playwright test tests/e2e/{capsule-live-activity,diff-reload-summary}.spec.ts` |
| 不启动 Unity Editor 能否检出脚本错误 | [Unity 验证路径](UNITY_CLI_SKILL_WORKFLOW.md)中的独立 Roslyn 编译测试 | `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib unity_editor::dotnet_compile::tests -- --include-ignored`，需要本机 .NET SDK |
| 临时测试是否越权、残留或冒充项目验收 | 查看版本绑定、重试输入、命令批准、进程树回收、恢复和局部输出断言 | `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib isolated_test::`，以及 `node --test tests/node/{shell-auto-approval,isolated-test-retry,runtime-automatic-validation}.test.mjs` |
| 编译受阻时的交付与反馈 | 回放包含子任务采纳、未完成修改和不同连接状态的事件 | `node --test tests/node/{runtime-compiler-handoff,workspace-mcp,capsule-model-feedback}.test.mjs` |

同一入口应能覆盖“有进展就继续”和“证据齐全就交付”两面。验收任务结果、权限、文件版本和最终状态，给模型保留不同工具顺序、轮数和表述的空间。只有在验证某个协议、边界或特定预算本身时，才把对应的固定序列、数字或提示文本当成断言。

### 生产回合排查

- `node scripts/analyze-agent-runtime-log.mjs /path/to/main-debug.log` 输出本地诊断摘要。省略参数时按 macOS 默认日志路径读取。优先按 Session、Turn、Run 和命令标识定位，分享前脱敏，保留原始记录。
- [执行证据回放](../scripts/replay-execution-evidence.mjs)用 `node scripts/replay-execution-evidence.mjs --run RUN_ID` 读取本机日志和会话库，也可指定 `--log FILE --db FILE`。需要支持 `node:sqlite` 的 Node.js。原始检查点通过校验后，在内存中按原调用、原生退出结果和文件版本重放到第一次 `awaiting_verification`。两条分支使用同一份原始答复，分别测试原回执和新调度器可确认的文件检查。针对误拦复现，加 `--verify` 会断言原答复曾被拦下且重判后原文可正常交付。运行过程不调用模型、不执行项目命令、不写会话。恢复计数反映固定历史上的判定变化，不能推算实际省时。
- `isolatedTests` 按实际结束回执统计局部测试、输入复用、故障类型和清理情况。旧日志可能缺少诊断。用同一命令的源码复制清单、临时文件、进程输出和 `expected_stdout` 核实覆盖范围。进程退出码为零只能确认进程状态，日志打印的用例数不计入工程验收。
- 核对同一 Run 的持久化事件、实际发给模型的上下文、工具回执和界面投影。模型提到某一步、清单勾选、一次文件写入都不能证明验收已过。复现停滞时，分别检查新证据、有效修复、剩余目标和不可执行的前提。检查已结束的 Turn 只有一条归属正确的可见结论。
- 旧故障可使用最小化的事件记录验证恢复，另用不同路径、文件名或输入做对照。把问题修在负责决策、授权、工具执行或展示的对应位置。特定项目的样本留在夹具中。

### 调试日志的统计口径与精简验证

默认日志保留事件、运行和命令标识、预算、工具定义长度、拒绝与错误。相同配置只记录变化，每 32 次准备重新记录一次完整配置。正常工具响应可省略已知默认值，只有同一派发已收到响应且四个用量字段逐项相等时才复用结算数据。开启“记录详细调度日志”可在后续请求中保留重复字段和逐阶段记录。两种模式都执行脱敏和单条 8,000 字节限制。

按时间顺序用 `parseAgentRuntimeLog` 读取，解析器按 Turn 和 Run 恢复 `configDelta`、`sameTools` 标记的字段，按进程、派发序号及命令恢复 `usageFromAudit`。单独读一行只能得到存储形式。轮转后缺基准或结算时，引用保持未解析。默认字段定义在[日志字段表](../src/lib/runtimeDebugLogFields.json)，修改旧版默认值时须区分 `wireDefaults` 版本。

| 要查的问题 | 核对方法 |
| --- | --- |
| 源码在哪里失去可编辑资格 | 对比累计 `sourceEvidenceCount` 与本次准备后 `editable` 中的文件数、窗口数、未保留行数和跨版本复核窗口数。拒绝时查 `source` 的请求标识、可见行、未投影行、已失效行、复核行和版本摘要。旧行号 `priorMatchedLines` 仅供定位。多目标拒绝解释首个缺失目标。 |
| 前缀为什么变了 | `contextPacks` 统计重新压缩的准备次数，`stickyReuses` 单列沿用。按 `contextAudit.steps` 查看实际派发，区分预算压缩、失效原因、历史追加、截短和改写。首个变化消息的索引从 0 开始。旧记录中同一准备的后续重试无法确定是否另行压缩。 |
| 连续多少轮没有新证据 | `recoveryOccurrence`、`recoveryStage` 沿用调度判断。恢复或重复读取时，`progress` 记录原因、距上次新证据的墙钟时间、待处理目标数、上次决策的新读、重复读和缓存回放次数。无上次新证据时耗时为空。 |
| 时间花在哪里 | 逻辑请求按命令计数，物理派发按进程和序号配对。排队与请求耗时分开，首次数据、模型输出、公开文字、工具、动态推理预算和结束原因均按次记录。缺少观测时留空。并发耗时不能直接相加推算用户等待。 |
| 反馈少在哪个环节 | `provider_result` 分列响应长度、归一化文字、公开说明和可用答复长度 `visibleChars`。结合 `projection_published` 的处理结果及 `capsule_delivery` 的收录、仅历史、草稿、缺失与面板展开状态。界面记录是快照，不代表用户已经阅读。 |

可给执行证据回放追加 `--verify-log`。脚本只在内存中精简匹配 Run 的日志，逐事件比较还原后的全部字段和分析结果。与 `--verify-progress`、`--verify-source-reuse` 联用会在精简副本上重跑相同断言。报告的字节差只计算已记录字段的去重收益。旧数据不能补测新增的流式计时，检查点重建的反馈历史也无法证明当时面板是否展开。

### 整个任务的用量与缓存

[日志分析脚本](../scripts/analyze-agent-runtime-log.mjs)的 `tasks` 将父任务与关联子任务汇总。按 `taskRunId` 找任务，用 `parentRunId` 和 `childRunIds` 查看各次运行。不要把父级统计和整任务统计重复相加。

- `totalProviderRequests` 统计逻辑请求，`totalProviderDispatches` 统计实际派发。重试可能让两者不同。
- 先看 `usageCoverage` 中的 `inputComplete`、`cachedComplete` 和 `outputComplete`。对应数据缺失时总量为 `null`，不能计为零。可查 `incompleteUsageStopReasons` 定位缺口。
- 输入和缓存数据齐全且总输入大于零时，`usage.cacheHitRate` 等于总缓存输入除以总输入。不要平均各次请求的命中率。节省量同时看 `uncachedInputTokens`、耗时和独立验收结果。见[日志分析测试](../tests/node/agent-runtime-log-analysis.test.mjs)。

### 推理恢复与工具截断

1. 对齐同一 Run 的请求、派发和响应。`runtime_v2_context_prepared` 中的 `thinkingBudgetTokens`、`reasoningOnlyTimeoutMs`、`bufferedToolTimeoutMs` 与 `bufferedToolSilenceTimeoutMs` 是取得执行槽位前的估算。实际预算还受剩余时间、吞吐量和并发量影响。
2. 在 `runtime_v2_provider_reasoning_truncated` 中看到 `clientStopReason="reasoning_only_timeout"` 时，查看 `bufferedToolSilenceTimeout`。为真表示等待原生工具时触及静默上限。新增推理可刷新静默计时，连接心跳不能刷新，总等待仍有上限。对照[计时策略](../src/store/runtime/adaptiveReasoning.ts)和[流式实现](../src/lib/streaming.ts)。
3. 服务端以 `length` 结束、已有工具调用且客户端未主动停止时，主任务记录 `runtime_v2_provider_partial_length_truncated`。用 `outputTokens` 和 `toolNames` 定位该次响应，核对每项调度与回执，再查下一次请求是否提示缩小剩余调用。不能从返回的工具名推断已经执行。
4. 启用自适应恢复和临时降档时，手动强度可在同一 Run 内因多次超时或截断而降低。主任务连续三次正常响应后可回升一档，最高回到配置值。分别检查[恢复策略](../tests/node/runtime-adaptive-reasoning.test.mjs)与[工具静默超时](../tests/node/runtime-reasoning-timeout-policy.test.mjs)。

### 长时间执行与 Capsule 记录

桌面开发模式会在工作流执行及终态落盘期间延迟 Vite 模块热更新。最后一个前台或后台工作流结束后恢复传播。开发服务器重启、原生程序重启和手动刷新不受此保护。保留会话版本冲突检查，不能用覆盖写入修复旧实例的保存失败。见[热更新并发测试](../tests/node/development-run-activity.test.mjs)。

验证通过但无法确认目标范围时，检查 `validation.completed.commandScope` 和当前写入版本。可选脚本或无法证明覆盖目标的包装命令需要补充有效验收，重复同样的调用不会补足证据。见[覆盖缺口测试](../tests/node/runtime-validation-scope-guidance.test.mjs)。

直接修改工作区时，按请求关联 `runtime_v2_context_prepared.deliveryProgress` 的调查阶段 `stage`、阶段首次事件 `stageSequence`、交付计时起点 `boundarySequence` 和累计主请求耗时 `modelMs`。用 `clientStopReason=reasoning_repetition` 和 `reasoningRepetition` 区分单请求循环与跨请求重复。调试不需要思考原文。检查点可以重放阶段、交接与停止回执，无法还原内存中的流式检测过程。分别运行[进度回放](../tests/node/runtime-delivery-progress.test.mjs)、[流式检测](../tests/node/runtime-reasoning-repetition.test.mjs)和[主子请求恢复](../tests/node/runtime-execution-reasoning-repetition.test.mjs)。

`node scripts/replay-reasoning-activity.mjs --run RUN_ID --log FILE` 将可匹配的主请求最终计数送入实际的 Capsule 回调，按单通道、思考持续增长的假设分别估算 Auto 和 xhigh 的超时机会。原始日志不提供逐片段时间，无法确定思考是否一直增长，或中途是否在缓冲工具参数。

在已加载本地模型的环境里，用 `REAL_OMLX_SOURCE_BENCH=pair REAL_OMLX_SOURCE_BENCH_XHIGH=1 REAL_OMLX_PREFER_SUBAGENTS=1 REAL_OMLX_TEST_GREP="source navigation benchmark" npm run test:e2e:real-omlx-plan` 验证两份临时源码的只读分析。核对报告中的 xhigh 请求数、子任务完成数、报告送达与引用事件、最终答案质量。加 `REAL_OMLX_SOURCE_BENCH_REQUIRE_HANDOFF=1` 会要求独立审查并检查带源码版本的派发及送达。再加 `REAL_OMLX_SOURCE_BENCH_STOP=1` 可单独验证子任务运行时点击停止，期望只有一次取消终态。

`node scripts/replay-execution-evidence.mjs --run RUN_ID --progress` 按命令和实际派发序号关联日志与检查点。可用 `--log FILE --db FILE` 指定只读副本。加 `--verify-progress` 会检查包含多次推理超时、混合重读、部分已写入清单及上下文压缩的直接执行案例。其他类型回合只需使用 `--progress`。

- [推理开销](../src/store/runtime/executionReasoningCost.ts)用原请求与重试的耗时、同次尝试的动作回执核对短时复用条件。[混合读取](../src/lib/runtime/executionReadPressure.ts)单独观察重复占比。新窗口仍可用于修复和补读，重复信号不触发强制写入或停止。
- 每个检查点都从原历史出发。进入验证后先核对未解决目标，再用清单已有的检查命令模拟一次提议，检查调度分类与授权。脚本不会运行这条命令。多个可进入验证的时点不能相加为实际检查次数。
- 工具对话由回执还原。在相同估算预算下，对照启用与关闭目标提示时的文件数和源码窗口数，并核对调用配对。日志未保存的完整请求无法逐字还原。
- 回放脚本分别统计模型反馈和执行记录。界面上，Capsule 的 M 按钮可回看模型反馈，执行步骤在聊天区的「本轮活动」中展开。旧检查点缺少的重试事实由日志匹配后只在内存里补充，脚本核对原反馈、验收证据与终态保持一致。固定历史上的策略差异无法证明实际节省时间或项目验收通过。

策略回归可运行 `node --test tests/node/runtime-execution-progress.test.mjs tests/node/runtime-direct-progress.test.mjs`。

对有单文件补丁或局部替换被源码校验拦截的记录，可运行 `node scripts/replay-execution-evidence.mjs --run RUN_ID --verify-source-reuse`。脚本用调试日志核对拒绝，用检查点恢复原提议和此前的工具回执。按日志估算预算逐轮重建上下文，分别启用、关闭片段复核，并在相同请求上单独撤销片段资格。检查先前成功修改的源码覆盖和原提议的只读预检，再移除读页正文或改动目标行，核对两种情况都被拦截。脚本需要至少一个可复现的受阻案例，不调用模型、不读写目标工程，也不执行语法检查或验收。独立边界测试见[源码回放测试](../tests/node/runtime-source-replay.test.mjs)。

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
- **跨语言工具链**　需要验证原生失败回执和恢复时，先构建 `cargo build --locked --manifest-path src-tauri/Cargo.toml --example runtime_tool_bridge`，再运行 `MAIN_NATIVE_TOOL_BRIDGE_TEST=1 node --test tests/node/runtime-structured-tool-outcome.test.mjs`。测试开关只属于测试进程。
- **前端交互**　Playwright 默认使用 `127.0.0.1:4173`。复用服务前确认它指向本次检出。代码替换了 IPC 的用例只能说明模拟路径通过。涉及安装包、真实模型或引擎的结论，另查对应环境下的实际结果。
- **真实模型**　针对 oMLX 的 `npm run test:e2e:real-omlx-plan` 与 `npm run test:e2e:real-omlx-chat` 使用专用脚本核对已加载模型。先核对具体用例和其外部访问范围，涉及写入时使用隔离副本。指定 `REAL_OMLX_WORKSPACE` 时传入预先准备好的非空副本。记录实际模型、运行条件及是否核查了任务结果。结构测试通过本身不足以声称任务语义或性能达标。

### 运行时改动的独立对照

[本地对照夹具](../tests/fixtures/runtime-comparison/README.md)说明了如何在相同权限、模型、初始文件和时限下重建两组测试。只对测试树中的样本和会话计数。只读任务要核对答案与源文件，修改任务要独立检查交付物，Unity 要核对新生成的 Play Mode 报告。保留超时、用户等待和未通过的样本。模型自报成功、工具命令正常退出和编译通过都不能替代行为检查。

已有两份独立验收的任务评测 JSON 时，运行 `node scripts/runtime-comparison.mjs --task --markdown baseline.json candidate.json`。去掉 `--markdown` 可输出 JSON。先看条件是否可比和双方是否通过，再判断耗时、用量差值是否有意义。见[输入与判读](../tests/fixtures/runtime-comparison/README.md#整任务对照)和[对照测试](../tests/node/runtime-comparison.test.mjs)。

[进程中断测试](../tests/node/runtime-interruption.test.mjs)分别切在排程后、写入后和回执提交后。启用 `MAIN_NATIVE_TOOL_BRIDGE_TEST=1` 时，[失败日志用例](../tests/node/runtime-command-diagnostics.test.mjs)还会跨进程检查采集、保存、权限和读取。[输入超限用例](../tests/node/runtime-input-recovery.test.mjs)在本地模拟接入协议和拒绝响应，不消耗云端额度。

### 仅在对照模型或缓存行为时核对 oMLX 状态

普通功能验证可复用已加载模型，无需卸载模型、清空日志或清理缓存。核对 `/v1/models/status` 中实际加载的模型及加载中状态，`/v1/models` 只提供可用列表。专用脚本依赖唯一已加载的目标模型。环境不符时记录未覆盖的真实模型路径，其他回归可以继续。

冷启动对照需单独取得用户授权，并先确认 `active_requests=0`、`waiting_requests=0`。记录目标模型、前缀命中率、索引块数及适用的分片数量和字节数。区分 Responses API 的 `response-state` 续接数据、调度器内存中的热缓存和 SSD 分片里的前缀缓存。在支持的管理接口确认模型已卸载且未在加载后，才可按授权通过认证管理接口处理缓存。完整冷启动结论需要核实内存状态、SSD 前缀分片为空和目标模型单独重新加载。无法核实时注明限制，保留用户数据，避免按目录或通配符删除缓存、会话状态或模型文件。

回放前核对适配器是否保留 `read_file_window` 的 `contentVersion`、完整的语法检查语义和事件记录的还原过程。模拟层丢失版本或读取旧快照时应修复该层，保留生产写入校验。

### 仅在核查 macOS 安装版时使用

`node scripts/verify-install-native-app.mjs` **会替换已安装的 MAIN.app**。仅在安装属于本次任务时执行，并先退出 MAIN。脚本构建本机测试包，验证前端及 Brotli 资产已嵌入可执行文件，执行 ad-hoc 签名并验签。默认将旧包备份至 `~/Library/Application Support/MAIN/App Backups/<timestamp>/`。传入 `--no-backup` 可跳过备份，替换时仅临时移走旧包用于失败回滚，验证成功后清除。脚本不调整版本、不启动应用。

已有成功 manifest 时，可用 `node scripts/verify-install-native-app.mjs --verify-only` 只读核对源码指纹、嵌入资产、签名和构建包与安装包的文件树哈希。默认 manifest 为 `test-results/native-app-install/build-manifest.json`，可用 `--manifest` 指定另一个路径。构建时若源文件变更，安装会中止。

本地 ad-hoc 测试包若出现旧签名要求不匹配或 Documents 目录读取受阻，可通过 MAIN 的“新项目”选择器重新选择已授权的目录，再检查实际读取结果和取消行为。安装脚本不修改 TCC 或授予完全磁盘访问权限。正式分发见[桌面打包与公开发布指南](Release_Guide_ZH.md)。
