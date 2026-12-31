# MAIN 文档与排查入口

**使用 MAIN**　从[用户手册](main-manual/overview.md)、[快速开始](main-manual/quickstart.md)或[问题排查](main-manual/troubleshooting.md)开始。

**修改 MAIN**　[仓库维护说明](../AGENT.md)说明产品目标和取舍。[架构](ARCHITECTURE.md)解释谁负责作决定，[运行内核](RUNTIME_KERNEL_INVARIANTS.md)说明哪些保证需要保留。按下面的症状找一个入口即可。

## 从问题找到代码

排查具体回合时，用 Session、Turn 和 Run 标识把用户输入、当次模型请求、工具回执和可见结果串起来。可用 [日志分析脚本](../scripts/analyze-agent-runtime-log.mjs)定位异常，按[测试与回放](TESTING_AND_REPLAY.md)核对原因。共享记录前先脱敏。

| 看到的现象 | 先查什么 | 相关回归 |
| --- | --- | --- |
| 子智能体未派发、过早等待、交接遗漏或停不下来 | [自动调度与日志](SESSION_COLLABORATION.md) | [派发与去重](../tests/node/runtime-automatic-subagents.test.mjs)、[暂存与恢复](../tests/node/runtime-grouped-writers.test.mjs)、[模拟交接](../tests/e2e/automaticSubagentFlow.ts) |
| 手机网页配对、局域网直连、跨屏会话、远程授权或通知异常 | [网页工作台与排查清单](REMOTE_CONTROL.md)和[中继部署](../cloud-gateway/remote-relay/CLOUDFLARE_SETUP_ZH.md) | [局域网联调](../src-tauri/src/remote_lan_test.rs)和[云中继联调](../remote-web/tests/relay-workspace.test.mjs) |
| 远程或后台会话调用 `create_workspace_session` 返回成功但新会话消失或列表不可见 | 查[单会话绑定](../src/store/sessionActionPort.ts)是否校验代次并委托根 Store，再按[启动回执](../src/store/managedSessionControl.ts)核对目标归属及 `durable` | [自控与跨会话](../tests/node/main-self-control.test.mjs) |
| 回合中途 KV 前缀缓存突然失效、输入 token 飙升或工具被中途增删 | 检查[思维历史重放](../src/lib/openAiChatReplay.ts)、[上下文锚点追加](../src/store/runtime/executionProviderAnchors.ts)、[尾部动态工具](../src/store/runtime/executionProviderTools.ts)与[请求 `tool_choice`](../src/store/runtime/executionProviderRequest.ts) | [原生工具历史](../tests/node/streaming-native-tool-history.test.mjs) |
| 讨论变成写入，或要求实施却被要求先做计划 | [意图接纳](../src/store/workspaceComposerIntentAdmission.ts)和[预检](../src/lib/intentPreflight.ts)是否保留本轮目标和限制 | [预检权限](../tests/node/intent-preflight-authority.test.mjs) |
| 只读分析反复查找，全局聊天有答案却不结束 | [只读推进](../src/lib/runtime/readOnlyProgress.ts)是否识别新证据，[回答选择](../src/lib/runtime/providerAnswer.ts)是否接受了完整回答 | [只读流程](../tests/node/runtime-read-only.test.mjs) |
| 模型找不到工具，或工具可见却执行不了 | 分开检查[本次请求的工具目录](../src/store/runtime/executionProviderTools.ts)、[按需发现](../src/lib/toolSearch.ts)和[实际授权](../src/store/runtime/executionAuthorization.ts) | [工具可用性](../tests/node/runtime-workspace-tool-availability.test.mjs) |
| 加载技能后仍不能执行脚本，或全局聊天有命令回执却无法结束 | 对照[附件与脚本](SEMANTIC_INTENT_ROUTING.md#会话附件与脚本型技能)、[当前权限](TRUSTED_EXECUTION.md#skill-外部只读目录)与[完成判定](../src/lib/runtime/completion.ts) | [附件与技能](../tests/node/runtime-chat-artifact.test.mjs) |
| oMLX 找不到图片模型，或脚本未收到权重路径 | 核对[图片模型设置](main-manual/local-models.md#配置-omlx-图片模型)与[命令环境](GLOBAL_SKILL_PACKAGES.md#local-image-models) | [本地模型绑定](../tests/node/local-image-models.test.mjs) |
| 本地模型一直思考、静默超时或工具参数被截断 | 对照[推理恢复与工具截断](TESTING_AND_REPLAY.md#推理恢复与工具截断)和[本次请求](../src/store/runtime/executionProviderRequest.ts) | [等待策略](../tests/node/runtime-reasoning-timeout-policy.test.mjs)、[自适应恢复](../tests/node/runtime-adaptive-reasoning.test.mjs) |
| 同一任务换模型后参数丢失、工具调用变成文字 | 先比较[流式协议](../src/lib/streaming.ts)的原始输入与解析后的动作，再核对[下一次请求](../src/store/runtime/executionProviderRequest.ts)是否保留调用与回执 | [原生工具历史](../tests/node/streaming-native-tool-history.test.mjs) |
| 已获准的动作反复要求审批，或补丁意外跳过确认 | 区分[调用风险](../src/lib/toolCapabilities.ts)、具体参数、授权归属和[执行前复核](../src/store/runtime/executionToolGateReceipt.ts) | [工具能力与审批](../tests/node/tool-capabilities.test.mjs) |
| 刚读完文件又要求重读，补丁被拒绝 | 对比[下一次实际请求](../src/store/runtime/executionProviderRequest.ts)中的源码范围、[写入预检](../src/store/runtime/executionMutationPreflight.ts)和磁盘版本 | [上下文](../tests/node/runtime-execution-context.test.mjs) |
| 修复还在推进却停止，或完成后重复总结 | 对照同一 Run 的[阶段变化](../src/lib/runtime/phaseTransition.ts)、[下一动作](../src/lib/runtime/decision.ts)和[收尾判定](../src/store/runtime/executionOutcome.ts) | [直接执行进展](../tests/node/runtime-direct-progress.test.mjs) |
| 验证失败被覆盖，修复后未复验 | 核对[验证命令](../src/lib/validationContract.ts)、[待复验项](../src/lib/runtime/validationRetry.ts)和当前文件版本 | [自动验证](../tests/node/runtime-automatic-validation.test.mjs) |
| 测试已通过却漏验目标，或同一画面反复出现 | 对照[验收项与回执](../src/lib/runtime/executeEvidence.ts)、[截图投递](../src/store/runtime/executionValidationVisual.ts)和[画面分组](../src/lib/validationVisual.ts) | [目标覆盖](../tests/node/runtime-core.test.mjs)、[截图投影](../tests/node/validation-visual-projection.test.mjs)、[画布](../tests/e2e/validation-visual-canvas.spec.ts) |
| 图片已生成但外观仍未验收 | 查[工作区成图验收](RUNTIME_KERNEL_INVARIANTS.md#工作区成图验收)与[图片检查](../src/store/runtime/executionImageInspection.ts)的投递、顺序和摘要 | [图片检查测试](../tests/node/image-inspection.test.mjs) |
| Unity 未打开就无法检查脚本 | 核对[编译路径选择](../src/lib/runtime/csharpCompilation.ts)、[原生编译](../src-tauri/src/unity_dotnet_compile.rs)和实际需要的验收层次 | [编译与回退](../tests/node/runtime-unity-compilation-fallback.test.mjs) |
| 计划被反复要求确认或无法续接 | 比较[计划记录](../src/store/runtime/planLedger.ts)、[批准版本和续接目标](../src/lib/runtime/planContinuation.ts) | [计划续接](../tests/node/runtime-plan-continuation.test.mjs) |
| 子任务互相等待或报告未被采纳 | 区分[并发准入](../src/lib/modelLaneCoordinator.ts)、[交接](../src/lib/runtime/subagentHandoff.ts)和[父任务汇合](../src/store/runtime/executionSubagentJoin.ts) | [交付引用](../tests/node/runtime-subagent-citation-delivery.test.mjs) |
| 停止、排队、切换会话后出现重复回复 | 对照[队列](../src/store/workspaceTurnQueue.ts)、[检查点](../src/lib/runtime/checkpoint.ts)和[最终投影](../src/store/runtime/projectionTerminal.ts)的身份 | [会话恢复](../tests/node/session-runtime-restore.test.mjs) |
| 重启后检查点缺失或副作用结果未知 | 对照[增量保存](SESSION_PERSISTENCE.md#事件追加与快照回退)、[派发栅栏](SESSION_PERSISTENCE.md#冷恢复规则)和实际回执 | [检查点诊断](../tests/node/runtime-checkpoint-diagnostics.test.mjs)、[进程中断](../tests/node/runtime-interruption.test.mjs) |
| 已写入但任务清单或 Capsule 状态不对 | 比较[任务证据](../src/lib/runtime/turnTaskEvidence.ts)、[验收事实](../src/lib/runtime/terminalFacts.ts)和[展示投影](../src/store/runtime/projectionPort.ts) | [活动展示](../tests/e2e/capsule-live-activity.spec.ts) |
| 普通回复多出画布，打开后内容混入项目 | 分开检查[回答结构](../src/lib/canvasAnswer.ts)、[画布文档归属](../src/lib/canvasDocuments.ts)和用户动作 | [画布文档](../tests/node/canvas-documents.test.mjs) |

这些测试用于定位问题。比如排查直接执行时，可以在仓库根目录运行 `node --test tests/node/runtime-direct-progress.test.mjs`。只通过这条命令不能证明真实模型或桌面流程也已通过。

## 按需深入

- **界面设计**　[面板设计与开发指南](PANEL_DESIGN_GUIDE.md)涵盖 Capsule、弹窗、按钮语义和手机窄屏适配。
- **对话与执行**　[语义路由](SEMANTIC_INTENT_ROUTING.md) · [回合生命周期](RUNTIME_LIFECYCLE.md) · [会话持久化](SESSION_PERSISTENCE.md) · [受信任执行](TRUSTED_EXECUTION.md)
- **项目与工具**　[项目基线和规则](PROJECT_INIT_BASELINE_DESIGN_ZH.md) · [全局技能包](GLOBAL_SKILL_PACKAGES.md) · [Unity 工作流](UNITY_CLI_SKILL_WORKFLOW.md) · [AIMAX 网关](../cloud-gateway/aimax/README.md)
- **运行时评估**　[本地对照方法](../tests/fixtures/runtime-comparison/README.md) · [MAIN 3.0.0 发布时的运行时改动、实测与回退](RUNTIME_V3.md)
- **交付**　[贡献指南](../CONTRIBUTING.md) · [测试与回放](TESTING_AND_REPLAY.md) · [桌面发布](Release_Guide_ZH.md) · [安全报告](../SECURITY.md)

## 文档发生冲突时

以用户当前请求确定任务，以当前工作树的生产调用点、实际请求和回执核对行为。若行为偏离了产品目标，记录偏差和复现条件，避免把缺陷写成标准。调整规则时在负责该主题的文档说明依据，其他入口用链接引用。

[历史设计和事故记录](archive/README.md)与[版本说明](releases/README.md)保留当时的场景。测试夹具、工作区生成的需求文档和导入的知识库资料只提供样例或参考。它们不会给当前任务增加指定工具、轮次、审批或完成条件。
