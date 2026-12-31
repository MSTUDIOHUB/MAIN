# 子智能体调度与调试日志

发送前开启「子智能体」。桌面和手机共用提交时的偏好。历史成员记录只用于查看、停止旧作业和清理。用户明确指定的跨会话操作仍按原始授权和会话身份执行。

## 派发

开启后，首个有空位且允许并发的模型请求可用 `spawn_subagent` 提出独立任务。模型选择目标、范围和自己的主线工作，调查可与主线工具放在同一批。预检首读或被过滤掉的工具不消耗首次提示。没有独立范围建议时，只读调查仍可从明确的项目相对路径开始。禁用、串行、权限不足或容量用尽时不接纳新的可选提案。

同一回复中的两个只读调查可以共用明确列出的辅助文件。两边的必查目标、父任务保留范围和写入范围继续互斥。已有作业与后续清单共用调度和去重。用户明确要求委派的直接执行需要本轮子报告完成交接，缺少交接时保留主任务成果并标注部分完成。

[决策入口](../src/lib/runtime/decision.ts)先处理待执行工具并收集已就绪报告，再检查工作范围和模型容量。每次登记后立即重新计算剩余名额，无需等待下一次主模型回复。

- [任务范围](../src/lib/runtime/automaticSubagents.ts)取自当前运行的有效清单、实施约定或已批准计划中依赖已满足的步骤。`depends_on` 引用清单中排在前面的任务 ID。主会话保留独立工作，共享目标不分派。一次实现可以覆盖同一操作的多个获准文件。
- [依赖判断](../src/lib/runtime/turnTaskDependencies.ts)由进度、派发和等待共用。目录检查可以保持部分完成。分支范围内的目标文件都有本次尝试的有效读取回执后，该分支就能先做只读分析。其他前置修改和验证仍需对应回执。已开始的一组修改保留原有分工，直接执行在阶段性验证期间也能派发新解锁的独立工作。
- [缺失目标](../src/lib/runtime/subagentReadCandidates.ts)只能用本次运行仍有效的实际读取辅助定位。多个任务可能匹配同一文件时暂不补全。搜索、目录列表、缓存重放和过期版本不能证明当前读取。清单和推断都不能单独授权修改。
- [只读审查](../src/store/runtime/proactiveSubagents.ts)核对问题、来源和版本。直接修改工作区时，单纯读过不同文件不会触发逐文件审查。清单前可独立确认的用户条件、不同未解决验证的明确诊断可支持分工。此外，在直接执行进入 `validating` 阶段后，若出现收敛压力（同一目标反复修改、修改后验证未通过或真实运行但未计入自动验收的诊断命令或隔离测试），运行时会自动派发针对当前改动后版本文件的只读建议性复核，并要求子任务亲自重读与引用当前源码。普通浏览、被拦截的命令和重放结果不算验证。主任务随后验证通过且子任务仍在运行时，可由 `finalJoin` 取消。显式委派、只读分析和已声明的调查沿用各自的授权。计划批准前只允许调查。
- [实施分工](../src/lib/runtime/automaticSubagents.ts)在已有多个当前来源时提示确认实际改动和检查。清单中的前置条件满足后，若仍缺实施约定，再提示记录操作、目标和验收。当存在多个互不重叠改动目标但 `record_execution_contract` 被 `execution_contract_invalid` 拒绝时，运行时还会区分原因：若因未读取目标文件而被拒，先提示补读再重提契约；若目标已读完，则触发一次性 `contract_retry` 修复重提引导，避免跳过契约而丧失并行写派发。各阶段按已调度请求去重，新增读取和重复提交同一清单不会重新触发。已有授权、版本有效且范围独立的实现任务优先使用可用名额，保留主会话正在处理的工作。简单修改可以直接执行。
- [请求通道](../src/lib/modelLaneCoordinator.ts)结合服务端限制、内存压力和并发观测决定实际请求数。登记的作业数可以高于当前探测中的并行请求数。子任务可以在主请求间隙运行，保留主请求名额。发生限流或内存压力时可以降并发或由主会话接手。

## 等待与交接

显式调用 `wait_subagents` 时默认等待全部目标。选择 `wait_mode="any"` 且有多个目标时，普通等待可先接回已就绪的一批报告，可能同时返回多份。其余子任务继续并发运行，主任务可使用已交接的证据继续工作。最终汇合和自动汇合不走这条提前返回路径。涉及暂存写入的验证仍须等待相关修改实际提交。

恢复时按[原命令边界回放交接](../src/store/runtime/executionSubagentHandoff.ts)。某次等待之后才到达的报告不能倒填到那次等待，也不能把报告已交付视为修改已采纳。

主会话和每个子任务各自管理[单次决策的纯思考预算](../src/store/runtime/adaptiveReasoning.ts)。需要再次推理时，首次请求与恢复共享预算，首段超额占用会扣减后续可用时间。已经出现工具调用或正文时按正常输出规则处理。重复思考和无动作超时共享同一进展窗口的恢复机会。耗尽后先收集进行中的工作，没有新证据时暂停自动重试。

[子任务上下文](../src/store/runtime/executionSubagentContext.ts)优先保留分配范围内仍然有效的源码片段。仅引用父级证据的报告可以作为建议交回，不计作新增验证。依赖已有读取而派发的分析任务在启动前和交接时核对目标版本。版本不符时由主会话接手，原范围不会循环重派。

模型派出的只读调查在报告交接后，可以用带文件版本的精确读取回执更新具名检查项。仅有文件名、搜索结果、未交接的报告和版本冲突不能记为已查。清单没有标明任务类型时，只有子报告覆盖了其中的文件，且每个目标都能对应到实际读取，才将这类非修改项认作检查。明确要求修改的项目继续核对写入。子任务的读取不替代父级写租约，也不能支持父级的 `no_change`。

主会话仍有独立工作且尚未推进时，对同一作业最多延后一次显式等待。确认依赖、已有结果或最终收尾时直接汇合。已完成的报告按子任务引用交付，交付与采纳分别记录。仅在已授权范围内暂存修改，汇合时核对文件、版本和权限。只完成部分目标时，剩余目标交回主会话。恢复时不重启可能产生副作用的写入。旧检查点中未确认的落盘结果需按实际版本重新核对。

## 如何查证

按 `turnId`、`runId` 和 `jobId` 关联同一轮的日志与事件。事件名和检查点见[调度端口](../src/store/runtime/executionSchedulerPort.ts)和[交接](../src/lib/runtime/subagentHandoff.ts)。

| 要核对的问题 | 证据 |
| --- | --- |
| 模型能否主动提出分工 | 核对请求的 `collaborationPreferred`、`modelDelegationAllowed`、`spawnSubagentAvailable` 和 `collaborationRequestMode`。历史工具声明保持稳定，实际调用再次检查当前授权和空位 |
| 是否派发 | `schedule_subagents`、`subagents.scheduled` 与 `runtime_v2_subagent_batch_starting`。未启动时核对权限、剩余时间、目标冲突和 `runtime_v2_subagent_schedule_rejected` |
| 是否真的并发 | `model_lane_admission` 的准入与排队原因、首个令牌、请求时段与 `model_lane_overlap_summary`。仅登记成功不能证明请求重叠 |
| 是否等待过早 | 对照 `runtime_v2_subagent_wait_deferred`、主会话新增证据、`runtime_v2_subagent_wait_requested` 和 `runtime_v2_subagent_auto_join` |
| 是否只收回部分结果 | 查 `runtime_v2_subagent_batch_joined` 的 `waitMode` 和 `remainingActiveCount`，再按作业核对[后续汇合](../tests/node/runtime-subagent-settled-auto-join.test.mjs) |
| 是否成功交接 | `subagent.completed`、`subagent.handoff_delivered` 和 `subagent.handoff_applied`。分别核对报告引用、实际提交的目标和最终验证 |
| 是否重复收尾 | 检查活动作业、`finalize_turn`、`run.completed` 和 `turn.completed`。暂停、取消和失败需要分开判断 |

[调度规则](../tests/node/runtime-automatic-subagents.test.mjs)、[写入与恢复](../tests/node/runtime-grouped-writers.test.mjs)、[等待](../tests/node/runtime-subagent-parent-work.test.mjs)和[界面模拟](../tests/e2e/automaticSubagentFlow.ts)使用隔离数据。使用已加载的本地模型运行 `REAL_OMLX_TEST_GREP="preferred Execute delegates" npm run test:e2e:real-omlx-plan` 可验证按钮偏好。这个场景使用临时 CSV 工程，提示不要求派发，检查首批分工、子模型输出、报告交接、实际测试及最终文件行为。
