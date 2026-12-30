# MAIN 架构与修改入口

MAIN 让用户从一次自然语言提交开始，按需获得回答、调查、可审阅的方案或经过验证的修改。优化时，先看用户要求的结果，再沿一次真实请求找到负责该决策的代码。模型根据已有事实决定下一步，运行时核对权限、动作归属和验收证据。

[维护 MAIN 的约定](../AGENT.md) 说明如何取舍。[最小运行内核与能力边界](RUNTIME_KERNEL_INVARIANTS.md) 记录跨模块约束。[排查索引](README.md)按现象列出代码和回归测试。遇到旧图、历史发布说明和未接入的导出函数，沿当前调用链和测试确认实际行为。

## 一次工作区提交如何执行

1. [Composer 接纳](../src/store/workspaceComposerIntentAdmission.ts) 保存输入及显式选项。[Store](../src/store/useAppStore.ts) 建立提交凭证、用户消息和 Turn，按 [Session 队列](SESSION_PERSISTENCE.md) 分发。全局聊天有独立的排队适配。
2. [意图解析](SEMANTIC_INTENT_ROUTING.md) 区分要做的工作、答复形式和本轮限制。明确要求修改时，多文件、复杂度或风险本身不要求先审计划。操作确实需要用户授权时，在对应边界处理。
3. [异步提交](../src/store/submitAsyncWorkflowRun.ts) 交给 [submitRuntimeRunner](../src/store/submitRuntimeRunner.ts)。Chat 和 Analyze 走只读路径，Execute 执行获准操作，Plan 生成方案。实现集中在 [Runtime 执行适配层](../src/store/runtime/)，共享[内核的事件与状态转换](../src/lib/runtime/)。
4. 模型可以直接回答、选用当前工具、补查事实或提出影响结果的问题。适配层将模型提议转换为结构化动作。执行前核对能力、审批、范围、文件版本等适用条件。涉及本机或网络的操作还要经过对应的 [Rust 执行边界](TRUSTED_EXECUTION.md)。
5. 实际结果进入所属 Run 的事件记录。模型可根据诊断继续修复，运行时按当前版本检查完成条件。会话、任务清单、Capsule、Diff 和最终答复从这些事实投影。详见 [运行时生命周期](RUNTIME_LIFECYCLE.md)。

## 如何识别运行时与协议版本

MAIN 只有一套生产 Runtime。内核位于 `src/lib/runtime/`，Store 适配层位于 `src/store/runtime/`。模块和回归测试按职责命名，例如 `checkpoint.ts` 和 [runtime-checkpoint-diagnostics.test.mjs](../tests/node/runtime-checkpoint-diagnostics.test.mjs)。[Runtime v3](RUNTIME_V3.md) 记录 3.0.0 发布时的架构演进。

[会话接纳](../src/lib/runtimeEngineSelection.ts)保留 `v2`，已有代码继续使用 `RuntimeV2Controller` 和 `runtimeV2Checkpoints`。这些名称用于接口和存储兼容。读取旧会话时按[检查点格式](SESSION_PERSISTENCE.md)和[事件协议](../src/lib/runtime/contracts.ts)校验。日志中的 `runtime_v2_*` 和模型请求中的 `[MAIN RUNTIME V2]` 也由当前运行时生成。

## 各层负责什么

- **模型与 TypeScript 运行时**　模型提出动作和回答。TypeScript 持有当前目标、调用范围、审批、证据和 Turn 生命周期。任务清单、内部步骤和协作按需使用。协议差异在适配层消化，项目专用判断留在对应验证器。
- **模型服务适配**　[streaming.ts](../src/lib/streaming.ts) 和 [请求适配](../src/store/runtime/executionProviderRequest.ts) 处理流、工具协议和请求预算。原生工具和文本兼容路径共享参数、权限与证据检查。模型服务不能批准计划或宣布 Turn 成功。
- **文件和进程**　[Rust 原生层](../src-tauri/src/) 的 `trusted_execution.rs`、`network_guard.rs`、`lib.rs` 等复核接入这些入口的具体操作。`harness/permissions.rs` 的 `PermissionGuard` 同时用于生产 Shell 和测试。
- **持久化**　TypeScript 决定接纳、队列、执行尝试归属、记录合并和恢复。`session_store.rs` 负责 SQLite 存储、版本比较后写入、分页与迁移。数据库不另行决定一个回合是否完成。
- **界面**　任务清单、活动历史和最终答复展示同一回合的不同事实。[投影](../src/store/runtime/projectionPort.ts)失败时先恢复已提交结果，不能为刷新界面重跑命令。
- **复现与评估**　Rust Harness 的 `RuntimeLoop` 用固定步骤和 Trace 验证确定性行为。实际工作区运行由 TypeScript 驱动。复现流程见 [测试与回放](TESTING_AND_REPLAY.md)。

## 评估一项新限制

假设模型第一次修改后编译报错。先核对编译器输入、文件版本、诊断和下一次请求实际可见的源码。如果缺的是新版本正文，恢复可见性并让模型选择补读或修正。把整个验证阶段改成只能跑命令，会挡住合法修复。反过来，若文件已被用户改动，仍要阻止旧补丁覆盖新内容。

用一对场景检验取舍，既验证正常请求能否少走一步，也验证越权、过期或缺少证据的请求能否仍被识别。优先在已有决策点调整，删除重复状态与过时提示，避免把一次故障的文件名、模型名、重试次数或建议步骤固化成所有任务的前置条件。
