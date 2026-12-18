# MAIN 运行时生命周期

从 [提交分流](../src/store/submitRuntimeRunner.ts) 找到当前 runner，再沿 [事件](../src/lib/runtime-v2/events.ts)、[状态转换](../src/lib/runtime-v2/reducer.ts)、[终态发布](../src/lib/runtime-v2/terminal.ts) 和 [界面投影](../src/store/runtimeV2/projectionPort.ts) 追踪同一回合。运行规则见 [最小运行内核与能力边界](RUNTIME_KERNEL_INVARIANTS.md)。下文区分运行时决策与兼容展示，避免两处各做一次决定。

## 一次提交与后续输入

工作区模型提交先接纳为 Turn，再根据 [本轮意图](SEMANTIC_INTENT_ROUTING.md) 选择策略。接纳时已有用户消息和非空标题。Chat 也走接纳、持久化、取消与结论流程。重复交付同一 `clientSubmissionId` 按原凭证去重，用户主动重新发送则创建新回合。

| 用户动作 | 工作区处理 | 影响 |
| --- | --- | --- |
| 运行中按回车发送 | Queue 创建新 Turn 和独立凭证，按 Session FIFO 排队 | 可携带附件、图片和独立的 Plan 意图，当前模型看不到这条新指令 |
| 引导当前回合 | Guide 将符合条件的纯文本附在正在运行的 Run 上 | 下次模型请求可用，沿用当前目标、限制和验收条件 |
| 将排队项转为引导 | 按凭证和目标 Run 校验，成功转交后移除原待分发项 | 原指令不会再单独执行 |
| 编辑或重试中断消息 | 新提交重新判断权限，保留旧运行记录 | 之前已落盘的效果不自动撤销。提交不同文本后，仅无已记录文件改动的已取消回合可从聊天及后续模型上下文隐藏 |

全局聊天的排队槽与工作区 FIFO 分开。引导的落盘、终态竞争和重启处理见 [Session 持久化](SESSION_PERSISTENCE.md)。关键入口为 [guideWorkspaceRun](../src/store/useAppStore.ts)、[guidance.ts](../src/lib/runtime-v2/guidance.ts) 与 [interruptedMessage.ts](../src/store/interruptedMessage.ts)。

## 身份和结论

- Turn 的归属由 `workspaceKey`、`sessionKey`、`sessionEpoch`、`clientSubmissionId`、`turnId` 确定。Run 还要核对 `runId`、`parentRunId` 和 `attemptId`。[执行身份适配](../src/store/runtimeV2/executionRunnerIdentity.ts)目前用同一 `harnessRunId` 初始化 `runId` 和 `attemptId`。一次模型重试或工具重试不自动创建新 Run。迟到回调不能覆盖另一次尝试。
- 按事件序号回放。相同时间戳、相似文本和当前打开的会话都不能建立归属。Runtime v2 通过 [checkpoint](../src/lib/runtime-v2/checkpoint.ts) 恢复。[turnRuntimeContract.ts](../src/lib/turnRuntimeContract.ts)、[turnRuntimeCheckpoint.ts](../src/lib/turnRuntimeCheckpoint.ts) 和 [turnEvents.ts](../src/lib/turnEvents.ts) 另有接纳及兼容职责，不能反向改写 v2 账本。
- `run.paused` 记录等待及继续条件。`run.aborted` 标记中止和清理。工具级 `failed`、一次传输中断、暂停及取消请求都不等于已发布结论。

正常完成的关键事件如下，省略中间工具、审核或恢复事件。

```text
turn.admitted
  run.started
  …
  run.completed(outcome, finalProjection)
  projection.published
turn.completed(outcome)
```

终态提交保留待发布的答复。崩溃后能按原始身份补齐缺失的发布步骤，无需再执行已提交的工作。一个 Turn 只接受一个最终结论。重复回调幂等处理，冲突结论不能继续触发审批、写入或界面副作用。

| 结果 | 用途 |
| --- | --- |
| `success` | 已交付用户请求的结果，适用的验收条件均有依据 |
| `partial` | 有可确认的交付，仍有明确未完成或未验证的部分 |
| `blocked` | 当前确实缺少可行路径，说明所需条件或用户决策 |
| `error` | 无法恢复的错误已有可见说明 |
| `canceled` | 停止后沿原回合完成取消结算，保留已提交效果 |

取消屏障先阻止迟到结果覆盖新状态，再按原身份完成清理和取消结论。参见 [sessionCancellationBarrier.ts](../src/store/sessionCancellationBarrier.ts) 与 [cancelProjection.ts](../src/store/runtimeV2/cancelProjection.ts)。兼容事件读取可将旧 `run.failed`、`turn.failed` 转成错误结论。新运行用 `run.completed`、`turn.completed` 的结果表达失败。

## Chat 与 Analyze

已有上下文足够时，完整回答即可交付。需要查阅项目、附件或网络资料时，使用接纳且获准的读取工具，按用户要求核对资料。业务文件修改需要另有实施请求。使用 Canvas 作为答复形式不改变这些条件。

[只读进展判断](../src/lib/runtime-v2/readOnlyProgress.ts) 区分新资料、新源码区间、重复观察和无效输出。重复搜索可能提示模型换方法或基于已有事实回答。恢复中仍可补查获准的资料，无需固定跑满几轮，也不能把截断的草稿当最终答复。网络能力和逐次审批要求沿用本轮接纳记录。

## Plan 的调研、草稿和审核

- 普通工作区 `/计划` 可直接调研。实质取舍用 `ask_plan_questions` 询问。显式访谈、访谈后再规划和项目规则草稿有各自的确认条件，详见 [planInterview.ts](../src/store/runtimeV2/planInterview.ts) 和 [planQuestionControl.ts](../src/store/runtimeV2/planQuestionControl.ts)。
- 规划阶段用真实只读回执建立带路径和版本的证据。模型可引用运行时签发的证据 ID。候选由同一个 [WorkPlan 校验器](../src/lib/runtime-v2/workPlan.ts) 处理。计划文档写入仅用于交付方案，不能借此修改业务源码。
- 可保存的正文仍有必要信息缺口时，可以保存附诊断的草稿，以 `partial` 交付。补全验证另建绑定原稿版本和摘要的 Turn。仅请求概念方案时，实际保存文档即可满足该交付。草稿和概念文档均不授予实施权限。
- 正式实施计划需要真实文档回执、版本、摘要、`SealedWorkPlanV1` 和匹配的 `RuntimeV2PlanReviewCommit`。Markdown 供阅读，执行任务从已封存的变更、依赖和验证项派生。

| v2 事件 | 当前 Run | 用户看到的结果 |
| --- | --- | --- |
| `work_plan.sealed` | `phase=reviewing`、`status=reviewing`，计划为 `pending_review` | 等待独立审批，兼容投影可使用 `plan.artifact_accepted` 和 `awaiting_approval` |
| `work_plan.invalidated` | 退回 `planning` | 按修改意见更新方案，旧版本失去审批效力 |
| `work_plan.approved` | 同一 Turn、同一 Run 回到 `preparing` | 按批准范围实施，继续校验当前版本及逐次操作授权 |

审核期间不发布完成事件。回答问题、保存文档、批准计划和批准某个工具调用分别产生不同效果。审批和恢复细节见 [planApproval.ts](../src/store/runtimeV2/planApproval.ts) 与 [planReviewProjection.ts](../src/store/runtimeV2/planReviewProjection.ts)。

**续接已结束的计划**　用户选择继续一份已批准但尚有未完成项的历史计划时，[续接入口](../src/store/runtimeV2/approvedPlanContinuation.ts)在同一会话代际中建立新的 Turn，绑定原计划与批准事件。[续接检查](../src/lib/runtime-v2/planContinuation.ts)核实可继承的交付与剩余目标，文件已被改动时先处理冲突。原终态不被改写。失效、已被替代或不匹配的批准不能用来继续执行。

## Execute 中的工具与修复

观察、修改、验证描述当前重点。一个典型流程可以是读取、修改、运行测试、补查诊断、继续修改、重跑原测试。修正过程中保留可用的安全读取和获准编辑。没有独立计划需求时，模型按任务选择是否列清单、记录实施约定或委派工作。

1. **选择工具**　通过 [工具目录](../src/store/runtimeV2/executionProviderTools.ts) 提供当前核心能力，按需发现其他工具。暴露给模型的定义、调用前授权、执行结果和完成判定各自负责一件事。未展示或无效的工具调用返回真实拒绝信息。
2. **确认依据**　检查下一次模型请求实际可见的源码版本、路径和范围。有效缓存可恢复可见内容。读取 A 后再读 B 不应自动丢失 A。涉及修改时，由 [写入预检](../src/store/runtimeV2/executionMutationPreflight.ts) 和实际写入边界核对当前版本、操作和权限。
3. **分别记录结果**　成功读取、实际写入、无需修改、没有执行和失败对后续动作的影响不同。同批前项失败时检查后项是否真的执行过。实际运行的命令即使非零退出，也可能已改变文件。重试前核对落盘状态，尤其是移动、删除和部分回滚。
4. **处理诊断**　补丁被拒时保留失败原因和当前源码需求。验证失败时先区分命令不可用、依赖缺失、断言错误与实现错误。已有事实不足就补查，仍有可行修复就继续。每次有效改动都要按新版本复验。可恢复失败不会自动变成只能改一个目标、只能再读一次或只能运行验证命令的阶段。
5. **判断完成**　核对剩余目标、实际交付、必要检查和阻塞性评审发现。中间一次通过不能结束未完成的多文件工作。当模型已交付完整结论且证据满足时，允许直接结束。已批准计划满足 [自动结算条件](../src/lib/runtime-v2/terminalFacts.ts) 时可省去额外的模型总结。

### 如何判断进展

[decision.ts](../src/lib/runtime-v2/decision.ts) 从执行事件判断是否持续缺少进展，[lifecycle.ts](../src/lib/runtime-v2/lifecycle.ts) 计算停滞时间。[providerRecovery.ts](../src/lib/runtime-v2/providerRecovery.ts) 定义两者使用的数据结构。新的源码覆盖、实际出现的新版本、诊断减少或新验证结果可以推进工作。回到本轮已见版本仍需复验，但反复在两个版本之间切换、重排同一诊断或只改命令说明不构成新的进展。

区分单次请求限制、传输静默、恢复停滞和调用方显式截止时间。默认没有因整个任务耗时或步骤数自动结束的通用限制。恢复停滞窗口只在没有有效进展时起作用，不能用来中断在途的慢调用。单次输出限制和推理恢复见 [executionProviderRequestPolicy.ts](../src/store/runtimeV2/executionProviderRequestPolicy.ts)。限制用于控制当前请求，无法证明任务完成或失败。工具本身的超时、用户取消、权限、上下文及持久化容量仍然有效。

## 验收依据

先识别用户要的结果。仅要求执行命令、外部操作或查询时，核对对应真实回执，无需虚构文件变更。明确要求“符合条件才修改”时，当前回合需要实际读取全部指定目标，并确认没有额外操作或验证义务，才能以无需修改结束。

实际修改后，按最新影响范围核对结果。普通直接执行未分类的条件可由匹配的有限验证覆盖。显式 `static`、`behavioral`、`interaction` 和计划约定仍按各自要求验收。具体判定见 [phaseTransition.ts](../src/lib/runtime-v2/phaseTransition.ts)、[validationContract.ts](../src/lib/validationContract.ts) 和 [validationReceipt.ts](../src/lib/runtime-v2/validationReceipt.ts)。

| 验证方式 | 可证明的内容 |
| --- | --- |
| 文件断言、语法检查、类型检查或编译 | 被实际覆盖的文件、版本和静态条件。不能推出运行时行为 |
| 有限测试命令或合适的内联断言 | 对应测试范围和实际断言。核对命令、工作目录、退出状态、超时与目标 |
| 浏览器或桌面交互 | 对应操作与后续断言。需要时核对因果关系及浏览器错误。桌面操作另需适用授权 |
| Unity 脚本、Editor、Play Mode | 普通脚本可先做离线 Roslyn 静态编译。Editor 专项和 Play Mode 各用自己的证据，尊重禁止启动 Editor 的要求 |
| 服务启动、工具发现、任务清单、建议用户复核 | 表示前置状态、意图或建议，不能独立证明必要检查通过 |

同一版本仍失败的必要测试不能被另一项成功检查覆盖。修复后 [validationRetry.ts](../src/lib/runtime-v2/validationRetry.ts) 可从已调度的调用中找回符合条件的原命令，重新走授权与版本检查。计划和已有实施约定按各自的检查项调度。确实缺少必要权限、依赖或信息时，保留已完成工作，按实际情况请求选择、暂停或报告剩余缺口。

## 子智能体协作

偏好开启时，模型可以直接完成线性任务，也可把独立调查、评审或验证交给子任务。用户明确要求或禁止委派时遵守本轮选择。前置调研、范围明确的审查与暂存写入需要的依据不同。查看 [协作决策](../src/lib/runtime-v2/collaborationDecision.ts)、[模型并发](../src/lib/modelLaneCoordinator.ts) 与 [执行端](../src/store/runtimeV2/executionSubagentRunner.ts)。

- `explore`、`review`、`validate` 保持只读。任务有独立目标、范围和证据。父线程可在等待期间继续其他工作。
- `implement/write` 只在获准的确切文件与操作范围内暂存。相关依据可来自实施约定、修正授权或获批计划。子任务持有写范围时限制重叠写入。父线程在 [汇合](../src/store/runtimeV2/executionSubagentJoin.ts) 时复核归属、全批版本、权限、审批和语法，再顺序提交。中途 I/O 故障可能只提交一部分。重启时先核对已有回执和磁盘状态。
- 调度、实际并发、报告交付、发现被采用、变更已提交分别记账。并发受实际在途请求、机器状态和服务容量影响，不能用排队数推断。分析和执行可按 `A.F1` 等短编号引用交付记录，计划正式采用仍要能从封存依据追溯。父线程负责整合和最终验证。

## UI 投影

ChatArea 展示被接纳的进展和唯一最终答复，Capsule 根据当前活动和回执展示状态。工具调用没有新说明时，旧说明留在反馈历史中。[任务清单](../src/lib/runtime-v2/turnTasks.ts)可来自 `update_tasks`、实施约定或获批计划。没有父任务清单时，也可显示当前 Run 中由模型委派的子任务。已写入与已验收分开。历史尝试可以失败，最终状态只看最新有效结果。

排查界面与实际结果不一致时，先比较同一 Turn 的原始事件、恢复后的 aggregate、兼容事件及渲染结果。用 [恢复代码](../src/store/runtimeV2/restoreCompletedTranscript.ts) 核对缺失或重复的最终消息。不要用助手中的“完成”字样、其他回合的相似文字或当前焦点猜测状态。
