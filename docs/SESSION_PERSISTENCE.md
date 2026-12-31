# MAIN Session 持久化与 Workspace Turn 接纳

定位问题时分开检查“提交是否接纳”“动作是否实际发生”“结果是否保存并显示”。提交已排队、用户已批准、文件已写入和验证已通过是不同事实。恢复时保留已发生的效果，避免重复执行。相关行为见 [回合生命周期](RUNTIME_LIFECYCLE.md)。

## 谁负责什么

| 内容 | 入口与职责 |
| --- | --- |
| 提交与分发 | [workspaceTurnQueue.ts](../src/store/workspaceTurnQueue.ts) 与 [useAppStore.ts](../src/store/useAppStore.ts) 校验提交身份、接纳凭证、队列顺序和恢复条件 |
| 尝试身份与可见状态 | [submitRunLease.ts](../src/store/submitRunLease.ts) 与 [投影](../src/store/runtime/projectionPort.ts) 绑定当前会话代际、Turn、Run 和尝试，防止旧回调覆盖新状态 |
| 运行事实 | [checkpoint.ts](../src/lib/runtime/checkpoint.ts) 回放事件，[checkpointPort.ts](../src/store/runtime/checkpointPort.ts) 协调内存更新和持久化 |
| 会话保存 | [ipc.ts](../src/lib/ipc.ts) 和 [保存协调器](../src/lib/projectSessionMutationCoordinator.ts) 在队头合并分页历史，处理同一会话的写入顺序 |
| SQLite | [session_store.rs](../src-tauri/src/session_store.rs) 和 [Tauri 命令](../src-tauri/src/lib.rs) 负责存储版本、比较后写入、分页及旧数据迁移。Rust 不重判队列、执行权、审批和任务结果 |

## 权威存储

开启会话记录后，桌面应用在应用数据目录下的 `sessions/session-store.sqlite3` 保存快照。旧 JSON 和 JSONL 仅供一次性导入。SQLite 启用外键、WAL、完整同步和忙等待超时。当前数据库 schema 为 2，Session 快照的 `storageVersion` 为 3。二者独立演进。数据库版本高于程序支持的版本时拒绝读写。

| 表 | 作用 |
| --- | --- |
| `session_snapshots` | 按 `(workspace, session_id)` 保存会话主体 JSON、单调 revision 与更新时间 |
| `session_runtime_checkpoints` | 按会话和 `turn_id` 保存检查点头 `header_json`、修订号、更新时间、事件数与可选的 `events_digest` |
| `session_runtime_checkpoint_events` | 在同一 Turn 内按 `seq` 保存每条 `event_json`，随所属检查点删除 |
| `legacy_workspace_imports` | 保存每个 workspace 的一次性旧数据导入标记 |
| `session_store_schema_migrations` | 记录存储 schema 迁移，不承载产品生命周期语义 |

数据库从 v1 升到 v2 时会删除 `workspace_turn_outbox` 和 `run_leases` 两张旧表，保留 `session_snapshots`。

[原生存储](../src-tauri/src/session_store/checkpoints.rs)把可拆分的检查点移入后两张表，在主体标记 `__splitRuntimeV2Checkpoints`，其余条目保留在原处。与 `messages` 完全相同的 `taskFlow` 可用 `__taskFlowSameAsMessages` 标记代替。读取时还原这些字段，核对每个 Turn 的事件数量和从 0 开始的连续序号。直接查看主体 JSON 可能看不到全部事件。离线分析可参考[证据回放脚本](../scripts/replay-execution-evidence.mjs)。

关闭记录或明确使用临时会话时，可仅在内存接纳，界面应区分 `memory` 与已落盘状态。临时保存超时只能将本次投影标为 `temporary`。保留用户的 `recordingDisabled` 设置，允许后续保存恢复持久化。

## 运行检查点

普通模型请求使用 `runtimeSnapshot.runtimeV2Checkpoints[turnId]`。务必区分数据库 schema、Session 的 `storageVersion`、快照 `storageRevision` 以及单个检查点的格式和修订号。一次会话保存可以包含多个 Turn。

1. [运行时检查点](../src/lib/runtime/checkpoint.ts) 的当前落盘格式为 `turn-runtime-checkpoint.v5`。它保存版本、归属、顺序事件、摘要和更新时间。可选迁移信息用于兼容。不另外持久化可由事件重建的 `aggregate` 和 `scheduledCommands`。
2. 读取原始 JSON 时用 `normalizeRuntimeV2Checkpoint` 或 `normalizeRuntimeV2CheckpointMap` 校验归属、版本、顺序和摘要并回放。只有规范化后才能读取 `.aggregate`。保存时用 `serializeRuntimeV2CheckpointMap`。调试器和测试也要走同一转换。
3. `subagents.scheduled`、`subagent.completed`、`subagent.handoff_delivered` 和 `subagent.handoff_applied` 分别记录调度、结算、报告交付和证据采纳。报告交付不证明采纳，暂存修改不证明已落盘。恢复后不能凭排队记录重建曾经运行的进程。
4. 旧 `turnRuntimeCheckpoints` 由 [turnRuntimeCheckpoint.ts](../src/lib/turnRuntimeCheckpoint.ts) 单独处理。旧的委派登记、`subagentClosureReceiptLedger` 及其预算只用于校验对应格式的历史任务，不能为当前 Run 补造证据。

### 事件追加与快照回退

查看 [检查点端口](../src/store/runtime/checkpointPort.ts) 的 `runtime_v2_ledger_committed.persistMode`，并单独核对会话是否启用记录、存储状态与修订号。

| 模式 | 何时使用 |
| --- | --- |
| `buffered` | 无引导变更时，子任务遥测和不带 `dispatchCommandKey` 的非最终展示可暂留内存。下一次持久化须包含这些事件 |
| `append` | 已启用记录，存储状态正常，会话和检查点都有正修订号，且没有待持久化的队列项或引导变更时，可按会话和检查点两个预期修订号在同一事务追加一条事件 |
| `snapshot` | 初次保存、暂停、恢复、Run 或 Turn 完成，以及不符合增量条件时，按快照路径保存 |

[增量写入](../src/lib/ipc.ts)返回 `fallbackRequired` 时，重新核对归属与版本并走快照路径。常见原因有旧快照尚未拆分、目标 Turn 不存在，或缓冲事件使库中事件数与预期检查点修订号不符。遇到 `revision_conflict` 不能无条件覆盖。

表中的 `events_digest` 用于存储层比较事件序列。v5 的 `aggregateDigest` 用于回放后验证聚合状态。验收增量写入时，应在下一次完整保存前重新读库，确认规范化成功且摘要与最新事件一致。 如遇 `aggregate_digest_mismatch`，可对照[增量追加后关库重读的复现记录](archive/RUNTIME_REVIEW_2026-12-31_ZH.md)。

### 冷恢复规则

- 会话读取时先校验工作区、Session、代际及 Turn。使用 [restoreCompletedTranscriptTail](../src/store/runtime/restoreCompletedTranscript.ts) 补齐合格的已结束回合。若结论已经提交而展示未完成，按 [终态记录](../src/lib/runtime/terminal.ts) 补齐缺失部分，不重跑工具。
- 应用重启不恢复进程内的控制器。旧的运行标记可投影为 `application_restarted` 暂停。不能据此把所有运行时事件改成暂停，或在新尝试下重复执行尚未确认结果的操作。
- 待审计划按原计划版本、文档摘要、请求和 Run 身份校验，恢复为 `pending_review / awaiting_approval`。失效控件应清除。只有旧文件名或界面状态时不授予执行权。
- 遇到事件容量、序列化或写入失败时，检查 `runtimeV2EmergencyTerminalEnvelopes`、最后一次有效检查点以及 [执行恢复](../src/store/runtime/executeCheckpointRecovery.ts) 或 [规划恢复](../src/store/runtime/planCheckpointRecovery.ts) 的处理。区分已交付、未验证和未能持久化的内容，不能靠丢弃检查点后重新提交掩盖故障。

可能产生副作用的调用先写 `command.scheduled`。控制器在派发前提交 `projection.published`，其中 `dispatchCommandKey` 对应命令的幂等键。启用记录时，栅栏落盘失败就不能继续派发。进程丢失后，仅对已通过归属、顺序和摘要校验的事件按[派发判定](../src/lib/runtime/effectDispatch.ts)处理。

| 最后可证明的事实 | 恢复行为 |
| --- | --- |
| 排程同时含 `requiresDispatchCommit: true` 和 `dispatchFenceDurable: true`，无匹配标记和回执 | 可判断未派发。重新核对归属、授权和停止状态后才可继续 |
| 已有匹配回执 | 复用回执，需要时补展示 |
| 无回执，且已有派发标记，或旧排程缺任一可靠性声明 | 记为 `effect_outcome_unknown`。阻止重放相同副作用，允许检查现状和推进独立工作。未解决时不能报成功 |

派发标记表示可能已执行。即使崩溃恰好发生在进入工具之前，也不能根据缺少回执推断“没执行”。此机制无法推断任意两个脚本是否具有相同效果。切回旧版前应先结束活动回合，核对不确定的操作。

### 失败命令的短期记录

- 启用记录的工作区主任务可将较长失败输出保存到同一数据库的可选表 [command_diagnostics](../src-tauri/src/session_store/diagnostics.rs)。正文与快照分开。普通历史仍会保留有界预览和模型已经查询过的有限片段。详细记录的到期时间不适用于这些历史消息。
- 详细记录自写入起最多可读 72 小时。每个回合的正文上限为 8 MiB，整个库为 64 MiB，超额会优先淘汰旧记录。上限按正文的字节数计算。数据库文件还包含索引、普通历史和空闲页。
- 完成或取消时随快照清理，删除会话时级联删除。应用启动、运行中每小时和写入时清理过期记录。读取还会核对时限与活动回合。后台清理失败时也不得返回过期内容。
- 禁录或临时会话只在当前执行实例的内存中保留详细输出。存储失败时也可降级到内存。没有可用正文时保留真实退出状态和预览，不重跑命令。切换会话、复制对话、恢复其他尝试或失去所需权限后，旧编号不能单独授权访问。具体边界见[命令执行结果](TRUSTED_EXECUTION.md#命令执行结果与回收)。

## 快照 CAS

同一工作区和会话的保存按顺序执行。新会话用期望版本 `0`，旧会话使用读取到的 `storageRevision`。Rust 在写事务中比较当前版本，冲突时返回 `revision_conflict`。成功时保留业务字段，更新存储元数据并返回递增的修订号。入队后可沿用前一次已确认的保存版本。若调用方入队时就已经落后，不得自动把陈旧内容标成新版本。

保存到队头时，`projectSessionSaveNeedsTranscriptBase()` 判断是否需要读取原始快照。遇到分页历史、缺少消息或回合列表时，先用 `load_project_session` 取完整基线。`prepareProjectSessionSnapshotForSave()` 对分页数据按行 ID 合并 `messages` 与 `runtimeSnapshot.conversationTurns`，对完整的非空列表执行替换。空列表保留磁盘历史。同步 `runtimeSnapshot.taskFlow`、`messageCount`、`turnCount` 后再保存。

保存协调器为操作分配有限时段，把略早于队列释放时间的 `mutationDeadlineMs` 交给 Rust。连接、事务及提交前均按截止时间检查，过期时返回 `deadline_exceeded` 并回滚。响应不确定时，下次先读持久化版本。迟到的响应不能越过后续保存、删除或清空操作。

## Workspace Turn 的持久化接纳

工作区使用 `clientSubmissionId` 识别同一客户端提交，用 `receiptId` 追踪接纳凭证，以 `turnId` 和 `userBlockId` 关联回合与消息。所有记录都归属具体 `sessionKey` 和 `sessionEpoch`。启用持久化时按以下顺序处理。

1. `acceptWorkspaceInstruction()` 验证提交身份，生成指令、接纳凭证、回合、用户消息和相应账本记录。
2. `reduceWorkspaceTurnQueue(... append ...)` 把精确条目追加为 `persisting`。同一 Session 的接纳写入被串行化，后续条目不能越过队头。
3. `isProjectSessionAdmissionProjectionOwned()` 仅允许接纳操作保存与 `allowPersistingWorkspaceReceiptId` 精确匹配的唯一 `persisting` 条目。普通自动保存、凭证不符或多个待持久化条目均不能提交该投影。
4. 保存成功就是持久化接纳点。TypeScript 随后执行 `commit`，把条目推进为 `queued` 并触发分发。
5. 如果保存已经成功，但用户在内存 `commit` 前切换会话，持久化的 `persisting` 条目仍算已接纳。下次恢复对应会话时会把它协调为 `queued`，调用方不得重发并制造第二个 Turn。
6. 保存失败时只回滚身份完全匹配且仍为 `persisting` 的条目。如果内存中仍保留该提交的身份，就用 `run.completed(error)`、`turn.completed(error)` 和可见最终说明收口。不能生成应用级 `failed` 终态。

普通工作区消息及 `/计划`、`/问我`（`/grill-me`）、`/规则`（兼容 `/init`）共用接纳路径。队列记录输入时的选择。重启后不能用新的界面设置替换本轮授权或限制。

### Queue 与 Guide 的持久化区别

工作区排队产生可独立执行的新 Turn。全局聊天的 `queuedUserMessage` 是独立的单槽队列，使用最新排队消息。工作区不向该字段写入新指令。

用户引导通过 `guideWorkspaceRun` 写入当前 Run 的 `guidance.admitted`，并在同一 Turn 显示带 `runtimeGuidance` 标记的用户消息。它没有独立执行权。[guidance.ts](../src/lib/runtime/guidance.ts) 按事件顺序把它带入后续模型请求，再根据模型响应、审核或终态投影为 `waiting`、`applied` 或 `unapplied`。兼容字段 `activeGuidance` 不能代替事件账本。

用户主动将可引导的纯文本排队项转交给当前 Run 时，检查目标身份、排队内容和检查点修订。工作区通过 `promote_to_guidance` 移除原待分发项及对应的占位回合。全局聊天只清除精确匹配的消息槽。转交失败不能吞掉新消息，恢复时不能重复执行已转交的指令。

桌面端撤回或删除单条工作区指令时，只处理该会话代次下内容和凭证均匹配、尚未被领取的排队项。两种操作都移除占位回合，并保留 `returnedToComposer` 标记，防止旧快照、历史分页或同一提交重试把它重新放回队列。只有撤回编辑（`return_to_composer`）会添加 `returnedDrafts`，删除（`discard_queued`）不改动草稿。全局聊天按待发消息身份清空单槽。

## TypeScript FIFO 状态机

正常分发时，队头条目依次经历以下状态。图中的 `removed` 表示已经不在队列中。

```text
persisting -> queued -> dispatching
                ^           |
                +-----------+  release
                            |
                            +-> removed  ack 或精确终态清理
```

- `claim` 只能取得 FIFO 队头，不接受用于跳过队头的 submission id。
- 队头是 `persisting` 或已被其他 claim 标为 `dispatching` 时，后续 Turn 不能越过它。
- claim token 包含 `claimId`、`sessionKey`、`sessionEpoch` 与 `claimedAt`。release、ack 和 remove 必须匹配精确 owner。
- `ack` 表示精确 Turn/Run adapter 已取得该 instruction。`remove` 只用于精确终态 owner 的清理。两者都只能移除当前已 claim 的队头。
- `return_to_composer` 可将尚未领取的指定待分发消息退回草稿。`promote_to_guidance` 仅转交符合条件的待分发消息。两者都不能截取正在执行的指令。
- reducer 使用显式 `expectedVersion` 与事件时间，返回 `applied`、`idempotent` 或 `rejected`，从而可做确定性测试和回放。

## 重启恢复

队列恢复由 `reconcileWorkspaceTurnQueueOnRestore()` 负责。

- 只接受与当前 `sessionKey` / `sessionEpoch` 精确匹配且 schema、身份、时间有效的快照。
- 保留原 FIFO 顺序。
- 把持久化的 `persisting` 或 `dispatching` 协调为无 claim 的 `queued`。
- 丢弃已经被精确 Run/Turn owner 接管或已经形成结论的条目。
- 不采用其他 Session、其他 epoch 或只凭相似文本推断的事件。

进程退出本身不能判定任务失败。根据对应回合的记录继续工作、恢复等待条件或补齐真实结论。

接管未完成的模型请求需核对检查点与 Run 身份。用户文本相似、同一计划阶段或相同的状态标签都不足以认领队头。

### 本地快捷命令的恢复

`local-fast` 当前缺少处理动作之前的持久化执行标记。即便磁盘仍显示 `queued`，命令也可能已经执行。重启时先依据同一身份核对最终消息、运行结果、`run.started`、`run.completed` 和 `turn.completed`。已完整则退队，可核实的缺失记录按原身份补齐。归属冲突时单独记录有来源的恢复回合，不能改写替代回合。

无法确认结果的待处理快捷命令会以可见错误结算并退队，不自动重放处理程序。这可能把崩溃前尚未执行的命令也列为错误。要改善该行为，先解决如何证明副作用是否已经发生。用户主动重试会建立新提交。

## Run 尝试所有权

`submitRunLease.ts` 用当前 Session、Turn 和已有 Harness marker 关联运行尝试。旧启动流程发现标记已被替换时，以 `HARNESS_RUN_LEASE_OWNER_LOST` 停止。标记和消息索引随会话保存，用来核对尝试归属。运行状态和结论从对应检查点及事件恢复，不能从标记猜测完成。这里的 Harness marker 属于 TypeScript 生产会话，与 Rust 的固定场景回放工具分开。

## Tauri Session 接口

以下命令用于索引、读写和清理会话快照。

- `list_project_sessions`
- `rebuild_project_sessions_index`
- `save_project_session`
- `append_project_session_checkpoint_event`
- `load_project_session`
- `load_project_session_meta`
- `load_project_session_page`
- `delete_project_session`
- `clear_project_sessions`

处理存储错误时匹配稳定的错误码，包括`invalid_input`、`revision_conflict`、`deadline_exceeded`、`corrupt_data`、`unsupported_schema`、`database_busy`、`database`、`io` 与 `lock_poisoned`。调用方不能匹配本地化 message。最终字段名以 `SessionStoreError` 的序列化契约为准。

## 恢复验收

按本次改动选择有代表性的正常和异常路径。可从 [会话恢复](../tests/node/session-runtime-restore.test.mjs)、[排队与引导](../tests/node/runtime-queued-guidance.test.mjs) 和 [检查点诊断](../tests/node/runtime-checkpoint-diagnostics.test.mjs) 开始。

| 变更点 | 要核对的情形 |
| --- | --- |
| 保存与分页合并 | 从同一版本排队的两次保存依次成功。已知过期的请求被拒绝。分页往返不丢失早期回合及业务字段 |
| 接纳与分发 | 保存前只能回滚对应的待持久化项。保存成功后切换会话不需重发。队头未释放时后续项不能越过 |
| 重启与接管 | 未完成的可恢复工作能重新入队。结果未知的本地快捷命令不被重放。旧尝试不能覆盖新回合或发布重复答复 |
| 运行检查点 | 分别从全量快照、单次追加和缓冲后回退的落盘数据重放。归属或摘要不符时拒绝采用，不能据此授权重跑 |
| [派发中断](../tests/node/runtime-interruption.test.mjs) | 分别覆盖可靠栅栏前中断、栅栏后缺回执、旧排程缺字段和已有回执，核对实际执行次数 |
| 计划与协作 | 有效的待审计划仍待审核，失效控件不能授予权限。交付的发现与已被采用的发现可分别追溯 |
| 队列转交 | 引导只由目标 Run 消费。转交、取消与结论发布发生竞争时，不重复执行或丢失消息 |
