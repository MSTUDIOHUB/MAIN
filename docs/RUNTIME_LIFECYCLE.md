# MAIN 运行时生命周期

> 状态：现行规范
> 事实源：`src/lib/turnRuntimeContract.ts`、`src/lib/turnRuntimeCheckpoint.ts`、`src/lib/turnEvents.ts`（兼容事件 schema v2）及其生产调用方。
>
> Workspace Turn 的当前执行策略入口是 `src/store/submitRuntimeRunner.ts` 与
> `src/store/runtimeV2/`。本文件描述 canonical Session/Turn/Run 与 UI 投影；
> Runtime 内部循环的修改边界见 [最小运行内核与能力边界](RUNTIME_KERNEL_INVARIANTS.md)。

## 一条模型提交就是一个 Turn

在工作区会话中，每条进入模型执行管线的用户提交都会先获得稳定的提交身份、接纳凭证和 `turnId`，然后才进入意图与执行策略。`Chat` 只是 Turn 的一种策略，不能绕过 Turn 接纳、持久化、取消或结论投影。

`/计划`、`/grill-me`、`/规则` 和隐藏兼容别名 `/init` 都走普通 Turn 接纳。显式命令确定 Plan 能力上界，Main 模式通过语义预检保留本轮的读取限制和逐次审批要求。`/规则` 与 `/init` 调查项目和根 `AGENTS.md`，记录结构化问答后保存版本化规则草稿。更新根文件需要用户另行编辑、审阅并确认，再由固定目标的 CAS 写入边界提交。

接纳同时创建用户块与非空回合标题；标题可以随后语义优化，但第一轮日志、侧栏和执行投影不能因为尚未取得模型标题而退化成无 Turn 的聊天消息。

重试同一客户端提交时，`clientSubmissionId`、receipt 与 `turnId` 用于幂等识别；它不是第二个 Turn。真正的新用户提交才创建新 Turn。

## 执行中的 Queue 与 Guide

active Run 存在时，Composer 输入有两条不同的 ingress，不能用一个模糊“发送”动作同时承担：

| ingress | 是否创建 Turn | 身份与持久化 | 约束 |
| --- | --- | --- | --- |
| Queue | 是 | 按普通 Workspace instruction 创建 receipt、`turnId`、用户块和标题，进入 durable FIFO；当前 Run 结束或释放队头后再执行 | 可携带附件、图片和显式 Plan 等新意图；active Run 中回车默认选择 Queue |
| Guide | 否 | 创建绑定当前 `turnId` 的一次性 `activeGuidance`，在当前 Run 下一次模型迭代前消费 | 仅文本；必须有 running Run；不能承载附件、图片或需要独立生命周期的显式意图 |

`src/lib/turnRuntimeContract.ts` 的 `decideTurnIngress()` 定义 canonical 决策：普通 `submit` 遇到 open Turn 时必须拒绝为 `active_run_requires_explicit_ingress`；`queue` 始终接纳新 Turn；`guidance` 只可附着于 exact running Run。UI 的两个按钮和 Store 的 FIFO/`activeGuidance` 是该语义的产品适配，不能把 Guide 伪装成历史 user Turn，也不能让 Queue 修改当前 Run 的上下文。

Guide 以 `guidance.admitted` 写入所属 Run。`src/lib/runtime-v2/guidance.ts` 依据完整 Run 身份和事件顺序，在下一次模型请求中追加带 `runtimeGuidanceId` 的 user message，并维护 `waiting`、`applied`、`unapplied` 投影。引导沿用原目标、Turn 身份和结论契约。`src/store/runtimeV2/checkpointPort.ts` 用同一归属检查协调接纳与正常收口。先到达的引导进入下一次有界模型迭代。终态先提交时，保留未接纳的输入供用户选择 Queue。

## Canonical Turn/Run 状态

`turnRuntimeContract.ts` 是不依赖 React、Store、provider 或 executor 的纯 reducer。canonical checkpoint 从有序事件回放，事件的 application sequence 是权威；时间戳相同也不能重排。

核心身份 fence 包括：

- Turn：`workspaceKey + sessionKey + sessionEpoch + clientSubmissionId + turnId`；
- Run：`sessionKey + sessionEpoch + turnId + runId + parentRunId + attemptId`。

迟到 callback、被替换 attempt、其他 Session/epoch 或相似文本都不能推进当前状态。兼容的 `turnEvents.ts` envelope 仍用于现有时间线与持久化消费者，但只能从 canonical transition 投影，不能反向覆盖 canonical state。

## 结论契约

应用层没有 `run.failed` 或 `turn.failed`。唯一的 Run 结论事件是 `run.completed`，唯一的 Turn 结论事件是 `turn.completed`；两者用相同的 `resultKind` 表达结果：

| `resultKind` | 含义 |
| --- | --- |
| `success` | 目标与必要验证均已完成。缺省 `resultKind` 仅为旧数据兼容，按 `success` 读取。 |
| `partial` | 已交付可确认结果，但仍有明确未完成部分。 |
| `blocked` | 当前 Turn 已给出受阻结论；阻塞条件与继续方式必须对用户可见。 |
| `error` | 发生错误并已给出错误结论。错误是结论种类，不是 `failed` 终态。 |
| `canceled` | 用户取消或取消屏障收口后的结论。 |

工具、Slash command、MCP 连接或进度项仍可使用操作级 `failed` 状态记录局部失败证据；这些状态不能代替 Run 或 Turn 结论。

## 合法事件序列

### 普通完成

```text
turn.admitted
  run.started
  item.* / progress.updated / approval.requested ...
  run.completed(resultKind)
turn.completed(resultKind)
```

一个 Turn 可以有多个有父子关系的 Run，但只能有一个被接受的 `turn.completed`。例如计划审阅 Run 暂停后，批准操作可以启动带 `parentRunId` 的执行 Run；这仍属于原 Turn 的连续执行。

`turn.admitted` 是 canonical contract 名称；兼容事件层可以继续保留既有 `turn.started` 展示/存储形状，但两者表示同一个已接纳 Turn，不能形成两次接纳。

### 暂停与续跑

```text
run.paused(reason, message)
...等待审批、外部状态或显式续跑...
run.started(parentRunId = pausedRunId) 或恢复当前执行链
...
run.completed(resultKind)
turn.completed(resultKind)
```

`run.paused` 是可恢复检查点，不是结论。它必须保留目标、已有证据、剩余工作、暂停原因和恢复条件。仅出现 `run.paused` 时，不得生成 `turn.failed`，也不得伪造成功结论。

### 取消

取消采用固定顺序：

```text
run.started
...执行、等待或审批...
run.aborted(reason)                 # 取消诊断/边界事件，非终态
run.completed(resultKind=canceled) # Run 结论
turn.completed(resultKind=canceled)# Turn 结论
```

`run.aborted` 用于停止控制、清理审批和记录取消原因；消费者不得把它当成 Run 结论。取消投影必须幂等，并且 UI 只能显示一个最终结论。取消事务已经发布并验证终态后，迟到返回的 provider 或 checkpoint callback 必须观察该外部终态并直接退出，不能再追加旧 checkpoint、触发 emergency terminal，或把正常 ownership 交接记录成基础设施故障。

### 错误收口

```text
error / item.completed(status=failed) # 可选的局部证据
run.completed(resultKind=error)
turn.completed(resultKind=error)
```

捕获到异常、模型空响应、工具失败或重试耗尽后，运行时仍必须形成用户可读结论并完成 Turn，不能把异常留成永久“执行中”。

## Plan authoring 与审核态

审批前的 Plan 由 `planRunner.ts` 和 `PlanLedger` 推进。普通工作区 `/计划`（`/plan`）保留原始目标，使用获准的只读工具收集带版本的 `WorkPlanRuntimeEvidence`，可在遇到实质取舍时调用 `ask_plan_questions`，再提交 `WorkPlanDraftV1`。修订后的候选仍经过同一个 WorkPlan compiler。

`/grill-me` 或明确要求访谈时，计划文档路径先用获准的资料缩小问题，再收集结构化答复。保存前要求有效的用户决策记录。没有工作区的普通 Plan 也使用文档路径，可按需提问或直接提交概念文档。答复与文档保存只完成规划阶段，WorkPlan 的实施权由独立审批授予。

Plan authoring 没有默认总时限，也不会将父线程年龄换算成 child 剩余预算。模型流和正在执行的工具可以跨越十分钟；只有调用方明确提供的 `lifecycleDeadlineAt` 才写入 `run.started` 并成为父子共享硬边界，拒绝或恢复都不得延长它。旧 checkpoint 没有该字段时按无默认硬限恢复。

无进展窗口复用只读证据比较，从 canonical provider/tool 回执推导：新版本、同版本新增源码覆盖或新交付的 child 证据清零；重复读取、回放、空响应、提交校验失败和传输失败不能续期。连续无进展只在请求之间更新策略，尚有活跃 child 时先 join，不能因父线程年龄取消它。没有可保存正文的协议错误继续提供安全读取与提交能力；已有正文的语义缺口进入草稿保存，不再整份重生成。普通错误次数不直接生成终态。

Plan discovery 与 synthesis 共用完整的 assistant/tool transcript，只在真实上下文压力下压缩完整工具组，并保护目标、末尾指令和最新回执。冷恢复从 ledger 重建实际工具内容，不重新收集概览或伪造缺失的历史正文。无进展压力只改变恢复策略，不直接构成 Plan 终态；显式预算耗尽及不可恢复传输失败为 error，权限或必需协作条件不足为 blocked，用户停止为 canceled。

可解析且正文非空的候选先评估执行准备情况。通过全部校验后沿用 seal、保存正式 Markdown 和审批流程；存在结构或验收缺口时保存带诊断的草稿，并以 completed(partial) 完成本轮。该 partial 由真实文档保存回执和明确缺口支撑，普通工具证据不能替代它。草稿不形成审批或执行权威，冷恢复保持同一 partial；保存失败只重试精确正文。“补全验证”另建绑定原稿 revision/hash 的新 Turn，继承目标、已确认选择及诊断，新文档归新 Turn 所有，通过完整校验后再单独批准。

Plan 的 canonical 顺序为：

```text
turn.admitted(strategy=plan)
  run.started(phase=planning)
  bounded read-only gather
  submit_runtime_v2_work_plan
  WorkPlan compiler -> seal -> Markdown/PlanPanel projection -> review commit
  plan.artifact_accepted(path, digest, revision)
    run.status = paused
    run.phase = reviewing
    planReviewStatus = pending
    pause = approval / subject=plan
```

child finding 的显式采用发生在 seal 之后：只有 sealed draft 的 exact basis 能产生
`subagent.handoff_applied(source=work_plan)`。被拒、malformed 或长度截断的 provider
结果不能靠正文中的 evidence ID 制造 adoption；如果 seal 已持久化而 receipt 尚未
写入，reviewing 冷恢复按同一 seal event 幂等补齐。

此时唯一合法 UI 兼容投影是：

```text
agentStatus = pending_review
conversationTurnStatus = awaiting_approval
isTerminal = false
```

实施计划进入 `pending_review`（v2 canonical `work_plan.sealed`；旧兼容投影 `plan.artifact_accepted`）不生成 `run.completed` 或 `turn.completed`，也不能被通用 done/idle 收尾覆盖。新 WorkPlan 必须有真实版本化文档保存回执，documentRef 的 owner、revision、path、contentHash 与 sealed WorkPlan、ReviewCommit、ActionRequest 和当前 Run 一致后才可批准。旧无 documentRef 的已持久化计划保持原有 `.MAIN/plans/plan.md` 精确绑定契约。仅保存概念计划文档的 Run 可在真实保存后正常完成，不进入执行审核。

- `changes_requested`：同一 Run 回到 `planning`，保留原始用户目标和已有版本化证据；新的 WorkPlan 通过同一 compiler 后替换 review artifact/revision。
- `approved`：精确审核请求通过校验并持久化 `work_plan.approved` 后，同一 Turn/Run 进入 `preparing`，再经普通观察、修改和验证阶段执行批准的步骤。不会为该批准另建执行 child Run；共享子智能体仍可在原有权限和调度边界内使用。批准不等于执行成功，另外要求的逐次工具审批仍然有效。
- 取消审核：依照 canonical 取消顺序收口，不把 `pending_review` 留成 done/idle。

Markdown 只负责审核显示。批准后任务和验证从 sealed typed graph 的 `C/D/V` 节点派生，禁止重新解析 Markdown 生成另一套执行真相。

## Execute 的稳定工具面

普通工作区 Execute 使用一个稳定且有界的读／改／验核心授权面，安全读取不因 observing/acting/validating 切换消失。成功 mutation 之后会产生验证债务：`validate` provider 目录保留有限验证和普通工具动作，也保留由当前 exact source 和实施契约支持的后续 mutation，避免多文件修复被阶段切换截断；任何新 mutation 都把验证债务移动到最新工作区边界，只有该边界之后的有限/行为验收才能完成。没有显式实施契约的普通 Execute 不因中途一次验证通过自动撤掉工具；模型提交自然最终报告时才检查当前证据。这样阶段表达当前重点而不是互斥权限振荡，同时不会靠固定轮数或总耗时强制结束。路径授权、修改前源码版本绑定、批准 WorkPlan scope、命令权限和完成证据仍由 runtime 硬门控制。

任务总时长与单次模型决策预算分离。普通 Execute 可以持续任意多步；但一次普通 `execute` 动作解码最多 4096 tokens，action window、`validate`、恢复动作与执行结论最多 2048。动作请求若只生成隐藏 reasoning，达到 4000 字符且仍没有可见语义或工具调用时，只取消该次 stream，关闭 reasoning，并带 `ACTION_OUTPUT_BUDGET_EXHAUSTED` 反馈立即重试一个结构化动作。纯 prose 无论长短都不能清偿 Execute/Validate 的 effect debt。最终恢复请求不再广告工具，只允许模型简短交接已改内容、证据缺口和人工验证步骤；已有真实修改时以 `partial` 正常收口，不能误报 `success`。上述边界只防止单次响应独占本地 lane，不是 Turn、Run 或复杂任务的时间／token 上限。

provider 的下一动作目录有一个不改变授权的短暂收敛窗口。若 exact source 已物化，且同一无效动作第一次被明确判定为重复、不同参数返回同一非空观察/失败诊断，或同版本缓存源码已经完成一次重物化，编辑阶段的 `closed_recovery` 只广告所有可用 mutation 工具；缓存重放本身仍被允许用于恢复被上下文淘汰的源码，但它返回后 exact source 已重新可见，下一决策不能再次打开读取分支。验证阶段已有 durable mutation boundary，因此第一次无动作／协议拒绝或等价重复观察后就关闭额外读取，只广告有限验证。恢复窗口不广告新建或等待 child：协作不能替代已经闭合的父线程动作，已启动 child 仍在后台继续并会在后续正常边界或终态前被收取。最新 mutation 被 source mismatch 或 parser preflight 拒绝、没有落盘时，只有最新失败目标拥有下一次恢复权；runtime 开放一个 target-locked 的新鲜读取批次，验收回执已有 `path:line` 时还会把读取限制在该行附近。一次成功补读立即进入 `corrective_mutation`，不会等待模型通过整文件翻页重新发现旧失败补丁；新 mutation 仍必须独立通过当前请求 exact source lease。连续三次纠错 mutation 都未执行则以 partial/error 诚实收口，任一真实 mutation 会清零该计数。窗口不设置 Run 截止、不绑定模型名。窗口内创建一个没有当前 source lease 的新文件会被 effect boundary 拒绝，不能用报告/说明文件清偿已有源码的 effect debt。成功 mutation 后恢复完整读／改／验目录；冷恢复时只有 durable ledger 与 canonical transcript 能重新证明未被同目标 mutation 失效的 source，缺少该证明就必须恢复读取，不能拿 process-local 状态制造写权限。

`mutation_committed` 只表示当前 `acting` phase 内出现了新的成功 mutation。若新提议被阻止、但更早的 mutation 尚未得到验证，状态机用独立的 `unvalidated_mutation_pending` 返回验证边界；不得把历史 evidence 冒充成本次工具成功。源码租约缺失、源码文本不匹配和目标范围不匹配都以结构化失败原因持久化。一个被 workset 淘汰但没有被同目标 mutation 失效的真实标准读取可在纠正轮重新物化；缓存 replay 本身仍不产生 source evidence，同目标 mutation 后的旧版本也永远不能恢复写入权。

浏览器、桌面和长驻进程生命周期保留各自的结构化启动、观察、交互和清理边界，因为 `launch -> observe -> interact/assert` 的顺序是真实安全与因果约束。它们不能被普通文件阶段用来重新引入 `read-only -> mutation-only -> validation-only` 振荡。调查 child 提供带来源的参考。实现 child 所获授权与符合操作要求的源码事实在 join 时重新校验。

每批工具结果先形成真实 source、mutation、validation、browser/desktop evidence，再考虑重复和协议软信号。软信号可以要求换动作、刷新事实或压缩上下文，但不得暂停、锁死目标或生成终态。修改目标的排他依据只有 exact path 的当前版本读取和 mutation preflight；不存在从模糊诊断猜出的 transaction lock。

当 mutation 因源码不匹配或 preflight 拒绝而没有落盘时，恢复读取只刷新可见源码，不消费这条失败事实。durable ledger 保留最新可纠正 tool-call identity，关闭更早失败目标的恢复所有权，decision view 脱敏被拒绝的 search/replace 正文，并把有界失败诊断作为尾部因果指令持续投影；只有真实 mutation receipt 才清除这组连续失败。失败后的一次成功目标读取由 ledger 证明，随即关闭读取并要求基于该可见范围提交 materially different mutation；重叠范围、从第一行重新开始和逐段翻完整文件都不能维持读取分支。

provider 在 action window 请求未广告工具时，该调用不会作为一般 request failure 丢回循环。runtime 把它记成一个 `effect: none` 的标准 assistant/tool 拒绝对，明确列出本次真实工具目录，并通过 `repeated_action_rejected` 进入下一次 reasoning-off 动作解码；相同未广告调用只替换自己的拒绝对，不增长上下文。这样模型既看得到“该动作已经尝试但不会执行”，ledger 也能累计真实的无进展恢复次数。

普通 Execute 没有从 Turn 接纳时刻开始计算的总耗时上限。持续流式输出、有效模型决策、工具动作、证据、修改或验证都允许任务继续，无论本地硬件使单步或整轮耗时多久。10 分钟只表示“连续没有形成可执行进展”的恢复停滞窗口；它不取消正在运行的慢请求，并会在下一条有效动作或证据处清零。模型流的无响应头、无首 chunk 或 chunk 间长期静默仍由单请求 watchdog 处理，该请求失败后回到共享恢复循环，不能直接把 Turn 判为超时。

Chat 与工作区/附件只读 analyze 也没有默认整轮时限。Web 能力是 Turn 接纳快照，不是执行策略；排队和恢复不会读取新的 UI 开关。重复结果连续两批没有增加事实时进入无工具总结，完整模型回答才可成功。单请求失败可恢复，但总结失败、无回答的租约耗尽是 error；权限不足是 blocked，用户停止是 canceled。10 分钟是无进展恢复窗口，不是慢模型的生命周期。

只读 checkpoint 的工具回执保留实际有界内容，恢复重建完整调用/结果对。终态提交保存待发布最终消息，允许在 run.completed 或 final projection 后崩溃时补完剩余步骤，维持 run.completed → 最终投影 → turn.completed 的唯一顺序。


Root objective closure audit 只恢复可选的稳定工作区能力面（有界读／搜／编辑／有限命令），不重新开放长驻进程、PTY、浏览器或桌面能力。后四类能力必须由各自的结构化生命周期 checkpoint 重新开启，避免已经成功的有限验证在最终核对阶段漂移成无关的交互终端循环。

## Evidence ledger、typed validation 与完成门

Plan 取证形成带 path/version 的 `WorkPlanRuntimeEvidence`；只有成功的真实只读结果可成为 `E`，模型摘要或未验证假设不能替代它。引用 evidence 的 WorkPlan 与 source observation 是同一个 provenance 链，裁剪或迁移时禁止生成悬空 ID。

批准后的真实操作进入当前 Runtime v2 Turn aggregate。source、mutation 和 validation 保留有序因果关系；相同毫秒时间戳不能重排“修改后验证”。直接 Execute 不借用 Plan 权威，但仍必须保留原始用户目标，并且只有最终修改之后的匹配验证可以形成成功。

typed validation primitive 的完成语义如下：

| primitive | 是否可关闭 required acceptance | 必要证据 |
| --- | --- | --- |
| `finite_command` | 是 | exact command/cwd obligation 的 `run_command` 完成，有限结束、未超时且 exit code 0 |
| `service_observation` | 否 | exact owner 的 PTY/服务状态；ready/running 只是前置观察 |
| `browser_interaction` | 是 | 受支持 action 成功、post-action assertion 通过，要求时还需 causal link，且无相关 page/console error |
| `desktop_interaction` | 是 | 与 browser 分离的 desktop adapter action/assertion 结果 |
| `assertion` | 是 | exact target/matcher 和声明 producer 的 typed `assertion_result` |
| `advisory` | 否 | 仅提示用户、外部或 runtime 后续复核 |

批准计划的 success 要求所有声明修改目标和 required validation 均有匹配 evidence；直接 Execute 的 success 要求至少有真实 mutation、最终 mutation boundary 后的行为验收以及 provider 的事实说明。未由结构化上游明确分类的直接 Execute criterion 默认是 `behavioral`，因此 build/lint 只能证明静态性质，必须再有真实测试、内联断言或 browser/desktop 观察；只有上游明确声明 `static` 时才可降低该 criterion 的验收类型。模型正文、无关成功命令、泛化文件读取或长驻服务已启动都不能宣告完成；存在缺口时必须继续循环或以 `partial/blocked/error` 诚实收口。

## 子智能体协作状态

开启协作后，模型可在批量读取前拆分调查，在修改其他文件时委派独立审查，在验证时交叉检查回归风险。子智能体面板在没有任务记录时也能打开。面板根据当前 Run 的请求和响应区分尚未提出委派、提案被拒和并发不足。内存压力提示来自当时的容量检查，不用当前读数解释历史任务。

日常执行记录实施契约后、计划批准进入执行后，模型可以选择让子智能体暂存代码修改。自主分工每个写任务独占一个文件，限于尚未完成的契约项或前置依赖已完成的计划步骤。主线程可以并行修改其他文件，汇合后统一验证。分析和计划审批前的子任务保持只读。

用户允许或偏好协作时，MAIN 在权限和并发容量允许的工作区请求中提供 `spawn_subagent`。父模型决定是否分工，可以直接提出范围明确的只读调查，让子智能体收集首批证据。已有版本约束的审查沿用当前来源和版本检查。运行时给出的候选仅供选择。父线程继续独立工作，必要时汇合结果，简单或线性的任务可以直接完成。只有用户明确要求时才强制委派。子任务接收自包含目标、相关证据、约束和现行实施契约，不继承父模型私有推理或完整对话。

`explore`、`review`、`validate` 保持只读，适合并行调查、独立评审和有限验证。`implement/write` 依赖父线程当前实施契约、明确的修正授权或已批准 WorkPlan。调用指定 create/modify/delete、具体 `implementation_plan`、成功标准和互斥的精确文件目标，按当前路径和操作校验源码依据。实现 child 在进程内暂存修改，共享工作区写入由父线程在 join 时执行。父线程可先处理独立工作。

join 先检查整个暂存批次，包括 child 所有权、WorkPlan scope、当前版本、工具权限、单次破坏性审批和语法。预检拒绝会阻止该批次写入。预检通过后运行时顺序执行文件操作并记录变更，任一步 I/O 异常可能留下已提交的前缀。恢复应检查实际工作区和已有回执，再决定剩余动作。child 持有写范围期间，父线程和其他 child 的重叠写入受限，最终验证在相关实现任务汇合后执行。恢复 action window 优先收束父线程的当前动作。普通 Execute 与 child 的退出由用户取消、显式预算或真实停滞及资源边界决定。

自动并发从父请求和一次并行尝试起步。两个在途请求均有实际模型进展后，MAIN 会根据系统内存压力和观测到的内存变化调整本地并发。macOS 报告警告时暂停新并发，严重时优先释放最新子请求。缺少系统压力等级时改用可用字节和请求预算。云端按模型服务的实际响应调节。手动配置的上限和总计八路的硬上限都包含父请求。新的本地 Run 和单独运行的父请求都能更新压力读数，旧快照不会持续阻止恢复。OOM、HTTP 429 和明确的并发拒绝会触发冷却，冷却结束后允许再次试探。child 单次 provider 步骤的输出上限为 8192 tokens，缺少预算时使用 4096。单次生成完成后仍可继续使用工具。只有调用方提供的有限生命周期预算耗尽时，终态才记录显式截止。

分派只读任务时，每个子智能体聚焦指定文件能够回答的一个问题。需要额外文件、外部文档或版本信息时，由具备访问权限的主线程核实。等待可选只读任务时，主线程填写启动回执中的任务标识和依赖该结果的后续动作。

在分析和执行中，主线程可以用 `A.F1`、`B.F2` 等短编号标出采用的子任务发现。字母按本轮调度顺序分配，数字对应原报告中的条目。MAIN 根据交付记录把短编号还原成完整证据 ID。面板按子任务统计首次明确引用的发现，同一证据支持的不同发现分别计数。只拿到报告不计采纳。旧记录沿用原有回执计数。

若子智能体已经获得新证据，却在推理中用完输出额度，支持关闭推理的模型服务可在原任务中关闭推理恢复一次。使用原生工具的只读审查在推理后刚写出部分正文就被服务端截断，且没有任何工具动作迹象或协议异常时，也共用这一次恢复机会。MAIN 丢弃截断内容，保留完整观察。子智能体可以补查必要事实或直接提交带来源的结论。审查报告按条核对引用。再次截断时，面板说明输出受限并显示保留的证据。日志分析分别统计截断、纯推理截断、恢复尝试和最终降级，交付与采用仍以各自的回执为准。

显式要求 Plan 使用 child 时，协作获取是 discovery 中的独立硬门：未 admission 前只能请求精确 `spawn_subagent`，不能提前合成或封印 WorkPlan。该请求无活动超时后只在同一实际 transport/surface 上恢复一次；90 秒约束无活动间隔，只有显式调用方截止才约束总时长；失败 command 的稳定 reason code 随 checkpoint 持久化，因此冷启动不能重置次数。第二次同面超时直接 `blocked`，日志必须记录真实 attempted/effective transport，不能把名义 stage 切换冒充 wire fallback。

Plan provider 的单请求 timeout 是 transport 无活动窗口，而不是完整生成的总墙钟：响应头、首个 chunk 与相邻 chunk 间隔分别受限，活跃流可以跨越多个窗口；空 keepalive 只证明连接仍存活，不得伪造模型进展、evidence 或 lane first-token。Plan 仅在调用方明确提供并持久化 deadline 时才拥有总时长硬边界，compact synthesis recovery 必须同时收窄输出预算并在能力允许时关闭 reasoning。

compact recovery 的输出预算与传输选择独立：首次收敛采用 structured response；失败后可切回 native tool，实际工具目录、日志与 checkpoint 必须一致。冷恢复从已结算的请求还原下一通道，不能重新锁在失败通道。重复的 provider tool-call ID 只能关联本次响应区间内的回执，不得引用后续请求的结果补齐中断历史。

父、子 provider 工具调用共享同一 schema normalization：数值/布尔漂移、默认值、路径和编辑别名先规范化，schema 未声明字段直接丢弃，再计算动作 identity 并执行。child 对一个已返回 `CHILD_EVIDENCE_REPEAT` 的同一观察再次命中时，即使模型改变了无效范围或附带字段，也以结构化 `closed_observation_loop` 降级；只有输出窗口或版本真正变化才算进展。该边界由结果语义触发，不是 child 总耗时或固定轮数限制。

每个已派生任务的状态机是：

```text
spawn_subagent
  -> queued / running
  -> read/search/(finite validation | stage a mutation batch)
  -> ordinary final text citing evidence
  -> parent wait 或终态 join
  -> batch preflight, then sequential writes for staged mutations
  -> completed / degraded / failed / canceled
```

runtime 只在普通最终文本和至少一条真实或合法继承 evidence 同时存在时编译合法结构化报告。实现 child 还需要 join 后的真实提交证据才可记为 `completed`。未形成报告或未通过提交预检时，已有新证据的 child 以 `degraded` 交回，缺少新证据则记为 `failed`，父任务取消时记为 `canceled`。验收使用已提交的修改及验证回执。父线程负责跨文件整合、最终验证和完成。

## 事件接受与幂等

`appendRuntimeEventWithResult()` 对生命周期候选返回：

- `committed`：首次接受；
- `idempotent`：同一身份和同一语义的重复事件；
- `conflict`：同一 Run 或 Turn 已有不同结论。

冲突事件不能再触发 UI、审批或 Session 副作用。刷新、恢复和重复 IPC 回调都必须经过同一幂等边界。

## 历史数据兼容

持久化的旧版 `run.failed` / `turn.failed` 只允许在读取边界出现。`normalizePersistedMainThreadEvent()` 将其转换为 `completed(resultKind=error)`；`withEventSchema()` 会拒绝在实时状态中创建旧失败事件。

只有读取兼容层可以认识旧事件。新代码、测试夹具和文档不得继续写入它们。

## UI 投影

- ChatArea 显示过程中可见说明和唯一最终答复。
- 进度胶囊显示当前 Run、暂停或结论状态。
- 时间线显示工具、命令和验证证据。
- 三个表面都读取结构化事件；不得从自然语言中的“完成”“失败”“暂停”推断生命周期。

Plan 审核是 canonical state 的非终态投影：当 checkpoint 表明 `planReviewStatus=pending`、Run paused 且 `pause.subject=plan` 时，三个表面都必须保持 `pending_review / awaiting_approval`。任何表面显示 done/idle 都是投影缺陷，不能通过修改助手措辞解决。

状态恢复时，先恢复事件与 Run/Turn 身份，再恢复可见投影。历史 `run.aborted` 若缺少 Run 取消结论，读取边界会补成 `run.completed(canceled)`；若对应 Turn 也尚未收口，则必须由精确拥有该 Turn 的取消投影补出 `turn.completed(canceled)`，不能把 `run.aborted` 本身当作结论。

对所有已加载且有权威 `turn.completed` 结论的 Turn，恢复投影都保证 exactly one 非流式、非空 `assistant_final`，不以 Harness marker 是否存在为前提：最后一条 final 是权威，较早的重复 final 降为 `assistant_update`；若 final 缺失，则生成恢复结论并把新块加入该 Turn 的 `blockIds`，同时投影 `done` 与 completed runtime outcome。不得从其他 Turn 的相似文本借用最终答复。

## 相关代码

- `src/lib/turnEvents.ts`
- `src/lib/turnRuntimeContract.ts`
- `src/lib/turnRuntimeCheckpoint.ts`
- `src/lib/runTransitionReducer.ts`
- `src/lib/runtime-v2/`
- `src/store/runtimeV2/`
- `src/lib/canceledTurnProjection.ts`
- `src/store/sessionCancellationBarrier.ts`
- `src/store/submitRuntimeRunner.ts`
- `src/store/submitAsyncWorkflowRun.ts`

持久化与接纳细节见 [Session 持久化](SESSION_PERSISTENCE.md)。
