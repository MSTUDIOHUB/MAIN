# MAIN 运行时与工作台排查记录 · 2026-12-31

检查对象为 MAIN 3.0.5 开发工作树，基于 `b1f6c901`，包含当时尚未提交的改动。以下是排查结果和修复建议，未修改实现或测试。行号用于定位当时的代码，后续请按函数名查找。

| 建议顺序 | 现象 | 证据范围 |
| --- | --- | --- |
| 1 | 增量追加成功后，重启可能无法恢复对应 Turn | 用实际 Rust 存储模块写入临时 SQLite，关库重读，再用 TypeScript 校验，稳定复现摘要不一致 |
| 2 | 动态加载脚本型技能后，全局聊天可看到命令，完成判定仍不接受相同的成功回执 | 调用实际接纳、工具选择和完成判定函数，注入合成回执。未连接模型或执行脚本 |
| 3 | 侧栏 Shift 连选只勾选了首尾两项 | 在 Playwright 的模拟会话中复现，断言失败发生在删除之前 |
| 4 | 两项架构检查失败，共七个模块超限 | 重跑 Node 测试，按相同算法逐文件计数 |
| 5 | oMLX 临时降档测试仍要求默认关闭 | 设置界面与当前默认配置一致，旧测试失败 |

## 1. 增量写入沿用了旧的聚合摘要

**影响窗口**　在 `runtime_v2_ledger_committed.persistMode` 为 `append` 后、同一 Turn 的下一次完整快照保存前退出，冷恢复可能过滤该检查点。事件行仍在库中。实验未观察到整段会话被删除，也未验证真实崩溃后界面如何提示。遇到这种情况应先保留存储副本和外部操作回执，不能把缺失的检查点解释为命令尚未执行。

### 哪一步失去一致性

1. [checkpoint.ts](../../src/lib/runtime/checkpoint.ts) 的 `serializeRuntimeV2CheckpointMap` 将事件与聚合摘要 `aggregateDigest` 一同写入 v5。首次完整保存时，[checkpoints.rs](../../src-tauri/src/session_store/checkpoints.rs) 的 `split_turn_from_entry` 把事件、修订号和时间拆出，摘要留在 `header_json`。
2. [checkpointPort.ts](../../src/store/runtime/checkpointPort.ts) 第 215–249 行算出了追加后的 `nextCheckpoint`。但 [ipc.ts](../../src/lib/ipc.ts) 的 `appendProjectSessionCheckpointEvent` 只用它更新本地缓存。发给原生端的是事件、身份、时间和两个预期修订号，没有新聚合摘要。
3. [checkpoints.rs](../../src-tauri/src/session_store/checkpoints.rs) 第 825–856 行插入事件，更新修订号、时间、事件数，并清空存储层的 `events_digest`。该字段用于比较事件序列。`header_json` 中的 `aggregateDigest` 仍对应上一次全量保存。
4. 同文件第 602–649 行按旧头部组装新事件。冷恢复经 [useAppStore.ts](../../src/store/useAppStore.ts) 的 `normalizeRuntimeV2CheckpointMap` 调用 [normalizeRuntimeV2Checkpoint](../../src/lib/runtime/checkpoint.ts)。重放后摘要不同，示例触发 `aggregate_digest_mismatch`。可查 `runtime_v2_checkpoint_filtered` 中的 Turn 和拒绝原因。

### 复现与对照

从同一归属的空 Turn 开始，用 `transition` 依次生成序号 0 的 `turn.admitted` 和序号 1 的 `run.started`。每步都用 `createRuntimeV2Checkpoint` 和 `serializeRuntimeV2CheckpointMap` 生成真正的 v5 数据，修订号分别为 1、2。

在临时目录用 `SessionStore::open` 建库。先以 `expected_revision=0` 调用 `compare_and_swap_session_snapshot` 保存第一个检查点。再调用 `append_runtime_v2_checkpoint_event`，两个预期修订号均为 1，只传第二个事件。确认 `fallbackRequired=false`，关闭连接并重开。用 `get_session_snapshot` 取回该 Turn，交给 TypeScript 规范化。最后用预期会话修订号 2 完整保存第二个检查点，再关库重读。

| 读取时点 | 检查点修订号 | 事件数 | 头部摘要对应的状态 | 规范化结果 |
| --- | ---: | ---: | --- | --- |
| 首次完整保存 | 1 | 1 | 第一条事件后 | 通过 |
| 增量追加并重新开库 | 2 | 2 | 第一条事件后 | 拒绝，`aggregate_digest_mismatch` |
| 同一状态完整保存并重新开库 | 2 | 2 | 第二条事件后 | 通过 |

这个对照直接使用项目的 Rust 存储源码和 TypeScript 运行内核，绕过 Tauri 窗口和 IPC 传输。现有 Rust 用例 `incremental_append_updates_single_event_without_rewriting_snapshot_json` 使用不带 `aggregateDigest` 的简化检查点。[Node 诊断测试](../../tests/node/runtime-checkpoint-diagnostics.test.mjs)覆盖错误摘要的拒绝行为。两组测试分别通过仍可能漏掉上述跨语言往返。

### 建议修复与验收

- 将追加后的聚合摘要与事件、归属和预期修订号一同传至原生端，在同一事务中更新检查点头部、事件行和版本。缺少必需信息时回退到受版本保护的完整保存。保留重放校验，不能仅清空摘要或跳过检查。
- 旧库可能已存在摘要不匹配的行。应单独设计诊断与恢复路径，保留原始证据。不能直接信任重算值来掩盖篡改、事件缺失或归属错误。
- 增加跨层往返测试，覆盖单次和连续追加、缓冲后回退、版本竞争、损坏的事件和错误归属。再把中断点移到副作用栅栏提交后、回执提交前，确认不会自动重放。

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib session_store::checkpoints::tests
node --test tests/node/runtime-checkpoint-diagnostics.test.mjs tests/node/project-session-ipc-revision-cache.test.mjs tests/node/runtime-interruption.test.mjs
```

## 2. 脚本型技能的工具范围与完成判定不一致

**触发条件**　目标先被接纳为 `requested_operation / artifact`，随后模型才用 `load_skill` 加载脚本型技能。显式选择脚本技能且具备执行条件时，[提交入口](../../src/store/runtime/submissionContext.ts) 第 193 行会避开这个纯附件分支。仅测试预先选定技能的任务容易漏掉问题。

### 最小对照

以[附件测试](../../tests/node/runtime-chat-artifact.test.mjs)第 299 行附近的动态加载场景为起点。保持 `explicitSkillIds=[]`，目录中放一个 `hasExecutableScripts=true`、允许隐式调用的技能。创建同一目标的 `turn.admitted`、`run.started` 和成功的 `load_skill` 调用及回执，回执含可解析的 `skill.loaded` 和对应技能 ID。

全局聊天用空工作区和 `GLOBAL_CHAT_KEY`。有权限的对照组还需设置会话临时根目录、当前与提交时的完全访问、自动审查、匹配的会话代次和运行标记。先用 [runtimeV2FullAccess](../../src/store/runtime/executionFullAccess.ts) 核对实际授权。仅在工具可见且附件范围未拒绝时，注入同一条非只读 `run_command` 的成功回执，`effectKind` 为 `external_operation`，退出码为 0。未注入 `create_artifact` 或额外写入。

| 环境 | `run_command` 可见 | 附件范围拒绝 | `runtimeV2CommandTaskReadyForConclusion` | `runtimeV2NaturalConclusionReady` |
| --- | --- | --- | --- | --- |
| 项目会话，默认权限 | 是 | 否 | true | true |
| 全局聊天，未开启完全访问 | 否 | 是 | 未注入命令 | 未注入命令 |
| 全局聊天，已开启完全访问 | 是 | 否 | false | false |

这里测量的是能否进入收尾。未实际调用 Shell，也没有证明生成了用户要的图片。真实任务可能随后补交附件、继续尝试或报告缺口，不能从这组数据推断一定会循环或重复执行。

### 分歧在哪里

- [readOnlyPolicy.ts](../../src/store/runtime/readOnlyPolicy.ts) 的 `resolveArtifactTurnSurface` 要求当前目录中有实际加载的可执行技能，并且具备执行上下文。[工具选择](../../src/store/runtime/executionProviderTools.ts)第 356 行接受工作区或实时完全访问。[附件范围检查](../../src/store/runtime/executionArtifactScope.ts)使用提交上下文，派发时仍需独立复核权限。
- [completion.ts](../../src/lib/runtime/completion.ts) 第 174–186、255–263 行另外推导 `artifactEscapedViaSkill`，排除全局聊天，并且只看是否存在成功的 `load_skill`。这里既排除了上述已授权全局场景，又未核对该技能是否确实带脚本。后一点仅说明判定条件偏宽，没有证明可以越权调用工具。
- 另一个测试缺口在同一附件测试的 `write_file` 回执。只把 `version` 从 `sha256-w` 换成 `sha256-` 加 64 个十六进制字符，项目对照组的 `mutationCount` 从 0 变为 1，两项收尾判定从 true 变为 false。检查 `standaloneOperation` 第 394 行与 `supportingCommandMutationsSatisfied` 第 485 行。前者要求无有效写入，后者仅接收 `command` 渠道。测试需要覆盖符合实际格式的文件版本。

### 建议修复与验收

先明确用户要求交付的是可下载附件、指定路径的文件，还是执行一次命令。为动态加载记录可回放的技能身份、执行依据与实际交付方式，使工具选择和完成判定能够核对同一组事实。历史授权仅能解释已发生的操作，恢复后再执行仍需当前授权。

不能只删除全局聊天判断，也不能把任意成功命令当成成图。附件需核对 `create_artifact` 回执及摘要，文件需核对目标和版本，有外观要求时还需对应的验收记录。回归应覆盖显式与动态加载、无脚本技能、撤销权限、错误技能 ID、命令失败、只读探测、缺少产物、真实格式的写入和冷恢复。相同交付要求与证据在两种会话下应得出一致结论。

```sh
node --test tests/node/runtime-chat-artifact.test.mjs tests/node/intent-preflight-authority.test.mjs tests/node/image-inspection.test.mjs
```

## 3. 侧栏 Shift 连选丢掉中间的会话

在[批量删除测试](../../tests/e2e/sidebar-multi-select-delete.spec.ts)第 210 行的场景中，先进入多选，再展开旧记录。勾选 2005，按住 Shift 点击 2008。第 242 行预期选中 2005 至 2008 共四项，实测只有 2005 和 2008。此时还未点击删除。其他场景的逐项选择、全选、取消和协作草稿确认测试通过。

**原因已定位到选择起点被提前改写。** 在开发构建中给 [Sidebar.tsx](../../src/components/Sidebar.tsx) 的 `toggleSessionSelection` 第 1167 行加只读日志断点，同一次 Shift 点击观察到下列两次计算。

| 更新函数调用 | `shiftKey` | 上一次选择集合 | 起点 | 终点 | 可见列表下标 |
| --- | --- | --- | --- | --- | --- |
| 第一次 | true | 2005 | 2005 | 2008 | 5 到 8 |
| 第二次 | true | 2005 | 2008 | 2008 | 8 到 8 |

[入口](../../src/main.tsx)启用了 `React.StrictMode`。两次计算的输入集合相同，但第一次在状态更新函数内修改了 `lastToggledKeyRef.current`。第二次读取到已改变的起点，跳过区间逻辑，只切换 2008。两次都收到了 Shift，列表中也存在两个端点。该现象已在开发构建复现，未验证打包版。

**建议**　在点击处理函数中先捕获旧起点和当前可见顺序。将选择集合的更新写成纯计算，在更新函数外只更新一次起点，或用同一 reducer 管理起点和集合。同步检查第 1186 行的 `toggleKeysBatch`。保留严格模式，验证正向、反向、连续区间、全选后再选、折叠后起点不可见、取消删除及重新加载。

```sh
npx playwright test tests/e2e/sidebar-multi-select-delete.spec.ts
```

## 4. 两项架构断言命中七个超限模块

[边界测试](../../tests/node/runtime-boundaries.test.mjs)第 30 行遍历两个 Runtime 目录的直接子文件，单个 TypeScript 模块上限 800 行。第 80 行起的测试对列出的适配层模块另设 550 行上限。计数使用 `source.split("\n").length`，包含末尾换行产生的空项。

每项测试遇到第一个断言失败就停止。当前先报告 `executionProviderRequest.ts` 和 `executionAuthorization.ts`。第二项测试名称还包含模型名和文本分支检查，本次失败点是行数，后续断言还需在拆分后复跑。

以下文件都在 [src/store/runtime](../../src/store/runtime/)。左侧历史版本用于区分存量超限和当前未提交修改带来的增量。两个版本之间的测试上限未变。

| 文件 | `dfa9e648` | `b1f6c901` | 工作树 | 上限 | 可优先拆出的职责 |
| --- | ---: | ---: | ---: | ---: | --- |
| [executionAuthorization.ts](../../src/store/runtime/executionAuthorization.ts) | 548 | 580 | 580 | 550 | 阶段和计划范围校验 |
| [executionAuthorizationContext.ts](../../src/store/runtime/executionAuthorizationContext.ts) | 548 | 711 | 711 | 550 | MCP 服务身份与派发前复核 |
| [executionProviderRequest.ts](../../src/store/runtime/executionProviderRequest.ts) | 778 | 918 | 1016 | 800 | 推理预算、重试状态和截断反馈 |
| [executionSchedulerPort.ts](../../src/store/runtime/executionSchedulerPort.ts) | 529 | 619 | 619 | 550 | 等待目标选择、部分汇合和剩余作业统计 |
| [executionSubagentProvider.ts](../../src/store/runtime/executionSubagentProvider.ts) | 652 | 805 | 819 | 800 | 子请求预算与超时恢复 |
| [executionSubagentRunner.ts](../../src/store/runtime/executionSubagentRunner.ts) | 776 | 876 | 876 | 800 | 子任务报告、验证和交接 |
| [executionToolPort.ts](../../src/store/runtime/executionToolPort.ts) | 537 | 670 | 672 | 550 | 写入后的租约失效和过期评审取消 |

七个文件在 `b1f6c901` 已全部超限。当前未提交修改又增加了 98、14 和 2 行，分别位于主请求、子请求和工具端口。建议按职责提取可独立测试的函数，保留现有端口、权限复核时机和事件顺序。拆分后复跑完整边界测试，避免只消除最先显示的两个断言。

```sh
node --test tests/node/runtime-boundaries.test.mjs
node --test tests/node/runtime-mcp-tools.test.mjs tests/node/runtime-adaptive-reasoning.test.mjs tests/node/runtime-reasoning-timeout-policy.test.mjs tests/node/runtime-subagent-settled-auto-join.test.mjs
```

## 5. 推理降档开关的测试仍使用旧默认值

[设置测试](../../tests/e2e/cloud-settings-model-select.spec.ts)第 311 行从空配置启动并切换到 OMLX。第 323 行要求 `local-effort-fallback` 初始为 `false`，实测 `aria-checked="true"`。若只改第一个断言，后续点击后的期望也会与初始状态相反。

[默认配置](../../src/lib/appConfig.ts)第 59–60 行将自适应恢复和临时降档均设为真。[持久化恢复](../../src/store/useAppStore.ts)第 18157–18158 行保留已存的显式 `false`。[设置界面](../../src/components/SettingsModal.tsx)第 3568–3569 行按同一规则显示。独立操作模拟设置页得到以下结果。

| 操作 | 自适应恢复 | 允许降档 | 降档控件 |
| --- | --- | --- | --- |
| 新配置首次打开 | 开 | 开 | 可用 |
| 关闭自适应恢复 | 关 | 开 | 禁用 |
| 重新开启自适应恢复 | 开 | 开 | 可用 |
| 点击降档开关一次 | 开 | 关 | 可用 |
| 再次点击 | 开 | 开 | 可用 |

**建议**　按当前默认值更新测试名、初始断言和切换后的断言。另设一组显式关闭的旧配置，验证恢复后不会自动开启。保留原有的思考详情开关独立性、禁用联动和切换 Provider 检查。图片模型选择与重新扫描用例已单独通过。页面使用模拟的原生接口，未运行真实推理或下载权重。

```sh
npx playwright test tests/e2e/cloud-settings-model-select.spec.ts -g "local reasoning preview|local image model selection"
```
