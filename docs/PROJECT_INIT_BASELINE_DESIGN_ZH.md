# `/规则`、计划访谈与项目基线

维护时先区分用户要求的规则草稿、可选的自动摘要和供模型查阅的项目事实。只有前两项涉及 `AGENTS.md` 的写入。一般代码修改可以直接执行，无需先生成规则、访谈或计划。

## 用户入口

Composer 的中文 `/` 菜单提供 `/计划`、`/问我` 和 `/规则`。`/grill-me` 也可启动访谈。`/rules` 与旧 `/init` 是 `/规则` 的兼容别名，可跟自然语言要求。旧 `--refresh` 仍可解析，但不再触发本地确定性事实快照流程。

`/规则` 通过正常的用户 Turn 与 Plan Run 调查当前项目及根目录 `AGENTS.md`，通过 ExecutionCapsule 询问会影响规则的关键约束，由模型起草规则文档。访谈结束保存草稿，并打开可编辑正文及 diff 的审阅窗口。只有确认保存才通过专用 IPC 核对目标与原版本并写入根目录 `AGENTS.md`。

工作区中的普通 `/计划` 直接进入 WorkPlan 调查，遇到有实质影响的取舍时可以询问。`/问我` 或在计划请求中明确要求先访谈时，进入需要记录用户回答的访谈流程。概念方案可以保存为计划文档。项目会话中的可执行 WorkPlan 仍须满足源码、依赖和验收要求，并另行批准执行。

## 问题、答案与恢复

`UserQuestionnaire` 定义稳定的问题和选项 ID，支持单选、多选、自由文本及选择数量约束。UI 提交 `UserChoiceAnswer`，包含完整 request ID、问题 revision 和逐题答案，不把多选拼成一个单值。运行时在同一 owner、Session epoch、Turn、Run、request 和问题定义上校验答案，拒绝缺题、重复题、外来选项、过期 revision 与重复提交。

问题通过 canonical `run.paused` 保存；验证后的答案通过 `run.decision_recorded` 持久化，成功保存后才恢复原 Run。重启不会新建一个访谈 Run，也不会将确认转换成 WorkPlan 批准。admission 后尚未开始 Run、已提问未回答、已回答尚未恢复等边界都从同一 ledger 恢复。

前轮可见对话从当前会话的持久化记录进入模型消息，当前 Run 的工具回执、问题与答案从事件记录恢复。所有内容共用模型请求的上下文预算。调查和追问期间可继续进行已授权的安全读取。若完成任务依赖子任务结果，需实际取得该结果。

## 计划文档

概念方案、规则草稿与可执行 WorkPlan 的 Markdown 均通过 `savePlanDocument` 保存，不使用通用 `write_file` 代写运行时文档。每份文档有不可变 owner（workspace、Session key/epoch、原始 Turn）、document ID、revision、精确 UTF-8 内容 SHA-256 及路径。

项目文档保存于 `.MAIN/plans/<documentId>/rev-N.md`；无项目会话使用应用数据目录中的会话计划根。不同计划有不同 ID，不覆盖同一个 `plan.md`。`PlanDocumentRef` 可读取指定版本，Rust 验证 owner、hash、元数据、CAS 和符号链接边界，丢失确认后的同内容重试幂等。

计划文档会附上从 canonical 问题与答案生成的完整“用户选择”记录，包括题目、单选／多选／自由文本答案和 request/revision 追溯信息。严格 WorkPlan 的 runtime-owned `decisionJournal` 同时参与 digest、Markdown 和 projection hash；旧计划无该字段时保持原字节与哈希。规则草稿不附访谈记录，以免将记录本身混入 AGENTS.md。

新的严格 WorkPlan review commit 与审批请求绑定同一 documentRef、正文和 projection hash；没有真实保存回执不能封存新文档计划，缺失或漂移的 ref 不能批准。旧无 documentRef 的已持久化 WorkPlan 仅保留原有 `.MAIN/plans/plan.md` 精确审批契约，不能把 Markdown 重新提升为执行权威。

## 规则草稿的写入边界

在开始规则调查时，运行时捕获根目录 `AGENTS.md` 的 canonical workspace、固定目标、原文和 base content version，并写入同一 ledger。多轮访谈和冷恢复复用该版本；若中断发生在捕获之前，恢复先补齐检查再继续。

模型保存的 `rules_draft` 只是草稿。审阅 UI 可编辑全文并同步 diff，允许清空后继续输入，空稿不能保存。编辑始终保留原 inspection 和 base version。确认时由现有专用 IPC 再核对 workspace、target 与 base version；并发修改、目标变化或工作区切换返回 stale，要求重新调查或审阅，不会静默覆盖。

现有 `AGENTS.md` 的人工内容是调查依据，模型须保留尚未被用户改变的规则。具备同一工作区的基线时，运行时生成或更新 MAIN 管理的摘要段落。确认写入始终使用根 `AGENTS.md` 作为目标。

### 可选的自动摘要

用户可在当前工作区的设置中开启“自动更新项目规则摘要”。`src/components/ManagedProjectRulesSettings.tsx` 先展示确定性差异，经用户确认后保存受管区块的摘要值及语言。以后 `src/store/useAppStore.ts` 中的 `refreshManagedProjectRules` 委托 `src/lib/projectInit.ts` 的 `refreshApprovedProjectInitBlock` 核对区块摘要和当前工作区，只刷新原先获准的 MAIN 区块，保留区块外人工内容。受管区块被手动改过、标记失效或无法安全更新时提示重新审阅。关闭此设置会撤销自动更新偏好。

## 按需加载项目上下文

`src/store/submitAsyncWorkflowRun.ts` 按本轮意图、已接纳能力和可复用的计划上下文选择读取范围。普通聊天可以跳过工作区准备，已限定范围的代码读取可跳过完整基线。禁止读取或要求逐次批准时，启动阶段不得代替已授权工具预取受限内容。排查上下文缺失时，先核对 `prepareWorkspace`、`includeProjectBaseline`、`deferWorkspaceReads` 与 `refreshWorkspaceAdmission`。

已接纳 Run 的 `workspaceInstructionContext`（包括显式空字符串）保存在本轮接纳记录中。多轮 Plan、父执行与子任务共享该快照，后续符合条件的新 Turn 才会加载更新后的指令。

baseline 包含 canonical workspace、manifest/lockfile/config 的路径与 hash、声明脚本及有界浅层拓扑；不包含模型推断、源码全文或验证成功结论。它为调查提供事实，不是规则、权限或源码修改租约。

个人知识库只来自当前消息显式选用的版本化引用，独立保存在 `knowledgeContext`。Plan 可用知识检索工具扩读原 scope；空、过期或错误 scope 不回退到整个知识库。引用与完整有界 JSON 一起保留，知识结果只记为参考工具观察，不成为工作区源码租约、执行审批或验收证据。

## 按改动选择回归

以下 Node 用例位于 `tests/node/`。例如修改受管区块时可先跑 `node --test tests/node/project-init.test.mjs tests/node/project-init-ipc.test.mjs`。修改项目事实识别或命令推荐时，对照 `project-baseline.test.mjs` 和 `project-validation-options.test.mjs`。

- `plan-interview-production.test.mjs`：真实 Plan producer、结构化回答、同 Run 多轮与 JSON 冷恢复、无项目文档、规则原版本捕获、独立 WorkPlan 审批、admit-only 中断恢复、前文与冻结规则。
- `user-questions.test.mjs` / `runtime-v2-user-questionnaire.test.mjs`：稳定 ID、基数、自由文本、过期和非法答案、canonical replay。
- `runtime-v2-plan-production.test.mjs`：严格 WorkPlan 工具与源码证据、子任务、协议恢复、完整终态及知识 scope；历史核心场景显式使用原 pre-interview checkpoint，不关闭新 admission 门禁。
- `project-init.test.mjs` 覆盖兼容命令、可编辑草稿、空稿、原始 CAS、并发 stale 和 MAIN 管理段落的生成。
- Rust `plan_documents` 及原 `project_init` 测试：版本、owner、lost-ack 幂等、CAS、hash、路径、符号链接与目标复核。
