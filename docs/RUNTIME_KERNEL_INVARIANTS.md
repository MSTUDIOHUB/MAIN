# MAIN 最小运行内核与能力边界

> 状态：现行开发约束
> 按生产调用点核验：2026-09-02
> 目的：在修改 Runtime 前先确定唯一所有者、真实能力和验收事实，避免重新堆叠 v1/v2 式特例。

本文严格区分三类陈述：

- **必须保持**：架构不变量，不等于代码已经完整实现；
- **已经接线**：从生产入口可追到实际调用点，并有聚焦测试或真实回放支持；
- **尚未接线**：合理目标但当前不能对用户宣称拥有。不得因为计划、类型名、UI 文案或未被生产调用的 helper 存在，就把它移入“已经接线”。

## 1. 生产事实源

当前工作区 Turn 的生产入口是：

```text
submitAsyncWorkflowRun.ts
  -> submitRuntimeRunner.ts
     -> Execute / Chat / Analyze: RuntimeV2Controller
     -> 审批前 Plan: planRunner.ts / PlanLedger
  -> 共享 Runtime v2 事件、检查点与投影
  -> provider/tool ports 与 Rust 受信任执行 / Session 存储
```

- `submitRuntimeRunner.ts` 对没有 v2 admission marker 的 Turn fail closed；生产没有 v1 回退。
- 旧 TypeScript `AgentOrchestrator` 可在 Git 历史中对照。Rust `RuntimeLoop` 通过固定步骤的诊断入口和 Golden 测试运行，Rust 的 `PermissionGuard` 则同时服务生产工具。生产模型请求使用上述 TypeScript runner。
- 文档、测试或 UI 声称某项能力前，必须能从上述入口追到实际调用点。仅存在导出函数不代表能力已经接线。

工作区自然语言接纳由 `useAppStore` → `resolveAndApplySubmitIntentRouting` → `resolveTurnRunIntent` 决定当前请求，再进入上述统一 Turn 路径。工作区存在、自动审批开启、开发主题或未来产物都不独立构成执行意图；讨论、选择记录、设计评审和聊天内文稿可以正常回答并结束本 Turn，后续用户输入沿同一 Session 继续。具体当前写入、修改代码、shell 或 Editor 操作仍进入执行策略；审批只决定已请求动作的授权方式，不能把讨论升级为 mutation。参考 Codex 公开的 [Turn 生命周期](https://learn.chatgpt.com/docs/app-server) 和 [权限边界](https://learn.chatgpt.com/docs/agent-approvals-security)，这是 MAIN 的接纳合同，不声称复刻 Codex 私有路由算法。

`commandDirective` 是上述意图的操作描述，不是独立授权。问句、引用、历史记录或禁止执行的说明中出现命令词，不能从二级元数据反向把只读意图升级为 Execute；真正的明确命令须由顶层意图接纳，显式执行选项及已批准计划仍按原授权继续。用户指定的命令与同轮限制冲突时，按验收同一套操作匹配条件检查可用工具。若连受限的专用工具也无法满足，直接说明阻碍，避免无效搜索或将审批当成放宽限制。

主模式下，本地和云端模型先在没有工具的情况下理解自然语言请求。关键词和续接短语仅作提示，不能决定执行模式、批准计划或恢复执行。显式模式限定可用能力，`/计划`、`/grill-me`、`/规则` 的正文仍需提取本轮限制和逐次审批需求。模型声明能力需求不会授予权限，也不能充当执行证据。

语义判断属于已接纳请求的 `intent_preflight` 阶段。只有原队列请求、会话版本、提交内容和控制器仍然有效，才可接续同一 Turn。格式错误或符合条件的截断允许模型在同一阶段再提交一次判断。失败时显示错误，存在歧义时请用户澄清，两者都不能按关键词启动工具。取消或恢复前的迟到结果不能被新请求采用。

无需额外上下文的普通 Chat 可直接采用模型给出的完整回答。模型建议的首批读取必须经过正常工具目录、路径、权限、预算和证据检查。完整合同见 [SEMANTIC_INTENT_ROUTING.md](SEMANTIC_INTENT_ROUTING.md)。

预检恢复与普通提交共用交接语义：同步提交确认接纳且精确 Turn 已采用该 claim 后，消费原 FIFO claim，再由异步 bootstrap 获取 Run。不能在二者之间重新排空同一 claim，也不能以预检耗时或一次界面重绘把有效交接判为失主；拒绝接纳、取消及身份不符均不能获得该确认。

Session epoch 来自 accepted instruction receipt 与 canonical Session metadata，不能由每个 Turn 临时生成。async admission 在首次异步操作前冻结 `runSessionEpoch`，readOnly、Execute、Plan 共用身份投影；receipt 与当前 Session 冲突时拒绝。空会话即使没有 runtimeSnapshot，也必须从保留的 Session metadata 取得同一代次；checkpoint 恢复归属校验不为此放宽。

连续对话由 `executionProviderHistory.ts` 的共享生产提示消费同一份 canonical user/assistant 历史，不另建决策记忆。用户明确选择、接受或委托选择才可记录为已确认；模型建议和推断、用户明确待定项应保持独立状态，沉默不构成同意。后续修改替代旧决定，汇总与文档依据用户原文校正模型先前擅自确认的内容。该规则是模型行为契约，不增加 Runtime 审批或终态门控；真实语义质量必须单独核验，不能由 mock 或结构性 success 推定。

## 2. 最小内核

Execute 只需要一个可重复的核心循环：

```text
保留原始用户目标
  -> 读取当前事实
  -> 做最小且有版本依据的修改
  -> 在最终修改之后验证
  -> 未通过则带着新证据继续读取/修改/验证
  -> 由结构化事实决定 success / partial / blocked / error / canceled
```

不可破坏的语义：

1. 安全读取在普通观察、修改、验证阶段始终属于同一授权面；阶段只表达当前重点。成功 mutation 会产生必须清偿的验证债务；`validate` 仍可接受由当前 exact source 和实施契约支持的后续 mutation，但债务随之移动到最新边界，旧验证不能完成新版本。ledger 已证明当前观察分支无效、且 exact source 仍物化时，provider 的下一动作目录可进入非终态 action window；验证窗口只保留有限验证，编辑窗口只保留有源码租约的 mutation。恢复窗口不开放新建或等待子智能体，避免协作逃避闭合的父线程动作。这不改变 durable 授权，也不产生终态。
2. 父线程直接编辑需要当前决策可见的版本化源码。实现子任务只可按实施契约、已批准 WorkPlan 或明确修正授权，针对精确排他路径暂存 create/modify/delete。父线程在 join 时先校验整个批次，再逐项写入共享工作区。顺序文件操作中途失败时，恢复需核对已落盘范围。
3. 每次修改形成新的验证边界；修改前的验证不能证明修改后的行为。
4. provider 正文只负责说明，不能创造 mutation、validation、permission 或 terminal 事实。
5. 重复读取、无工具响应、协议漂移和弱输出是推进信号，不是任务终态。
6. 最终 mutation boundary 后的真实证据完整覆盖所有必要验收条件时可以 `success`；普通 Execute 没有整轮 wall-clock 截止。验收尚未完成时，只有用户取消、权限或外部状态阻塞、兼容 transport 全部不可用、调用方显式预算、持续的 provider 恢复停滞和无法满足的真实验收边界可以提前收口，已有改动但覆盖不全时必须是 `partial`。
7. 流式 provider 的请求级 timeout 约束无活动阶段，不得把持续输出的本地模型按完整生成墙钟误杀；raw keepalive 可以续 transport lease，但只有真实 reasoning、visible text 或 tool delta 才能成为 model-progress/lane 事实。总时长由所属 Run 的 durable lifecycle deadline 单独约束。

“兼容 transport 全部不可用”必须由**没有任何兼容请求可以发出**或所有候选 transport
都已得到不兼容证据来证明。某个已经发出的 provider 请求发生 HTTP、连接、reset 或
timeout 错误，只是一次请求失败；它保留原始错误并回到共享恢复循环，不能被 adapter
改写成 `provider_transports_unavailable` 后直接结束 Turn。

新增循环规则前必须先回答：删除现有哪一条规则仍不能解决问题？如果能通过删除强制工具、轮数门、重复摘要或第二事实源解决，就不得新增恢复分支。

一次决策的只读或协作批次内，参数完全相同的源码窗口只读一次。实时观测和跨命令的读取各自执行。压缩上下文时，按批次保留同一符号关联的源码。模型重读同一版本时，优先保留原始调用和回执。压缩时仅用可覆盖的版本化源码替代重复窗口。同一版本的相邻窗口可以合并计算已读范围。再次读取其中一段仍然可用，不算新证据。当前批次的缓存搜索仍需交付真实调用与结果，不能只显示缓存命中。上一轮相关答复也参与预算分配。在同一个预算内，先保留当前问题、诊断与近期证据，再用剩余空间恢复较早的有效源码，包括已部分保留的批次内仍然有效的其他回执。装不下的大批次不会阻止较小的回执进入请求。缓存命中本身不提供写入权限。工作区可能发生变化后，父子请求都移除启动时的浅层文件树，保留原始任务、项目规则和依赖信息。日期与星期采用同一本地时区。

直接 Execute 按目标和版本核对当前请求中可见的源码。模型收到的文件清单仅列路径、可见行区间和完整性。版本来自实际回执，历史上读过某个文件不足以保证当前可从缓存恢复。读 B 不会撤销 A 的读取证据。写入 A 后，A 的旧版本失效，同批次中 B 的独立证据仍须通过磁盘版本校验。变更范围不明时清空全部旧授权。新读取的内容只能供后续模型决策使用。已提交的单文件写入如有版本回执，可复用仍在请求中完整可见且路径和 SHA-256 匹配的写入正文，或补丁回执内带版本的修改后源码窗口。最近一次变更的版本取自完整执行记录，即使该工具调用已从请求中压缩掉。若同一路径恢复为先前版本，仅在请求中有完整正文、字节摘要与最新成功写入一致、期间没有删除或不可信的外部变化时，才可重新使用。重放、失败和裁剪后的正文不能据此取得修改权限。未返回新正文的补丁只给一次刷新提示。

`write_file` 的真实操作由执行前的文件事实决定，不能仅按工具名视为新建。覆盖已有文件需要当前 provider 请求内完整可见的源码租约，并与预检读到的当前内容一致；预检内部读取本身不授予模型源码租约。只有明确不存在的目标才能走新建，并使用 create-new 写入防止检查后出现的新文件被覆盖；读取失败或存在性未知不能视为不存在。显式执行契约按真实 create/modify 操作匹配，只声明 create 不能覆盖旧文件。仅含 preserve 的契约不广告 mutation 工具，但安全读取和普通命令继续独立准入。

当用户允许按文件内容决定是否修改，模型可在语义阶段标出本轮请求中的具体路径。单独的条件修改只有在本轮实际读取了全部目标的带版本内容、无未结操作或额外验证义务、没有发生变更并收到完整结论后，才可按“无需修改”结束。普通修改、已批准计划、执行契约和真实写入仍遵守原有验收条件。只读 MCP 查询需以实际调用、目录中的操作名和真实结果为依据。工具搜索、审批请求和 Skill 加载本身均不能充当执行证据。

当前写入边界内取得带版本源码后，ledger 保留 `source_only_frontier`。决策提示说明用户要的结果和验收方式，引导模型在信息足以支持下一步时实施并验证。工作区修改尚未落地、上次读取复用缓存时，提示对应的事实。模型可继续核实缺失信息，自主选择获准的动作。读取不产生编辑义务。可见源码只列出路径、版本、范围和完整性，可用工具以当前请求实际提供的定义为准。每次补丁仍须通过当前源码版本、权限和已有契约校验。

普通 Execute 的时间语义是“进展驱动”，不是“从接纳开始倒计时”：模型推理、持续流式输出、真实工具动作、证据收集、修改和验证无论总耗时多久，都不能因为 Turn 年龄被取消。10 分钟只用于 `provider recovery stall lease`：它从第一次没有形成可执行结果的 provider 决策开始，在模型持续重复已拒绝动作、返回空动作或请求持续失败且没有新进展时累计；任一可执行决策或新的工具/证据边界立即清零。该 lease 只在两次动作之间检查，不中断正在进行的慢模型请求或工具。读取和有限验证仍可有单操作 watchdog；单操作超时是可恢复失败，不是整轮终态。

验证失败、同批跳过的检查和仍应修复的编译错误保持待处理。验证阶段的无工具总结保留在账本中供恢复使用。ChatArea 只展示已接纳的操作进展和正式回复。验证仍缺必要回执、且替代恢复未产生动作时，暂停并说明缺项。对于已确认缺少完整 Unity 工程、也没有可用工程验证的直接执行，运行时根据交付净变化生成 `partial` 或 `blocked`。模型总结和重复次数均不能补足验收。

自然语言中的分析、报告和总结只描述输出组织，不能压掉实现和验证目标。当前操作限制经语义解析后进入既有 canonical admission/checkpoint，工具面与执行授权共同窄化；批准具体动作不能突破当前限制。历史引文和 baseline 不能作为本轮限制。逐工具审批、参数、路径与源码新鲜度继续独立校验。

自然语言续接由同一次无工具预检从当前 Session 提供的计划候选中选择，区分继续、修订、讨论和新请求。候选 ID 需要精确匹配，多个候选都可能符合时先询问具体目标。计划绑定、审批和工作区状态校验由运行时独立完成。通过验证的续跑首轮模型请求使用已批准计划、确认记录、当前请求和精确绑定的 Skill 指引，既往工具效果仍由各自账本记录。

Plan 面板「继续完成」直接提交当前 WorkPlan 的精确标识，和自然语言续接共用 FIFO。原终态保持不变。新 Turn 核对同工作区、同 Session 代次的批准与计划文档，按原路径校验已提交文件的版本、待改文件的依据和待创建目标的缺失状态。新审批事件绑定原批准与已核验的步骤进度。继承的版本参与新验证边界，历史回执保留原 owner。文件漂移结束续跑并投影待复核路径。修订产生新版本和新审批，原计划的允许范围由路径、操作、依赖及精确命令共同限定。

面板续接与复核动作保留 Composer 模式。受阻后的修订回合使用只读 Plan 权限，先记录受影响目标的有界当前源码，再合成同一 WorkPlan 的新修订。协作开关在面板提交时冻结，符合权限、作用域和通道准入的独立审查按既有子任务账本派发。纯版本核对和已收口的回合不消耗子请求。

Chat 与 analyze 复用 `readOnlyRunner` 的公共 provider/tool adapter，但保持不同权限策略。Web 开关不参与路由：已解析为只读的自然回复中，无本地来源的对话进入 Chat，工作区或附件进入 analyze。`networkRead` 在可见 Turn/队列 receipt 接纳时冻结，并写入 `turn.admitted`；恢复以该 ledger 事实为准，旧 checkpoint 缺失时关闭网络。Chat 仅允许 `load_skill` 与快照允许的 `web_search/web_fetch`；模型参数和 Rust 自动 fallback 均不能切换选定的搜索 provider。

只读策略没有 4/8 分钟默认整轮 deadline。10 分钟恢复租约只在无语义进展后、请求之间检查；必须先接受有效回答或新证据，再考虑租约。成功工具回执并不自动代表进展：Web 版本忽略 query、顺序、追踪参数，按实际来源内容比较；文件读取按相同版本的新增覆盖计算。缓存回放、空结果和已覆盖事实不重置租约。按已结算的模型请求批次派生 `recoveryPressure`，指导指出信息缺口、重构查询或给出证据化回答；次数与历史 `iteration_limit` 不得切到强制总结或撤掉安全读取工具。回答未完成时保留正文与协议反馈，在同一恢复租约内修正，不按总结尝试次数终止；租约耗尽仍无回答时为 `error`，不能把工具证据投影为生命周期 `partial`。搜索结果只提供待核对来源：第一批新候选打开取证分支，持续改写查询不能代替读取来源并无限续租；实际新来源回执重新打开该分支。实际策略由 [readOnly.ts](../src/lib/runtime-v2/readOnly.ts)、[readOnlyProgress.ts](../src/lib/runtime-v2/readOnlyProgress.ts) 与 [decision.ts](../src/lib/runtime-v2/decision.ts) 共享。

Chat/analyze 的 canonical ledger 保留原有对话和当前完整 assistant/tool 对。出站视图中，相同 Web 回执正文用指向当前请求内首份正文的 `receiptReplayOf` 引用替代，仍保留每个调用与结果的配对；每次裁剪后重新建立引用，不能指向已删除的正文。只有实际超出输入预算（含系统指令和工具 schema）才移除重复工具组，再移除最早完整历史 Turn；单份超大回执最后以明确缺失标记缩短，保留配对。Execute/validate 继续原有 decision view。只读 `tool.completed.modelContent` 保存模型实际收到的有界回执；恢复从事件重建同一条 transcript 和 evidence ordinal，不能仅恢复 receipt 元数据后继续丢失工具结果。

完成候选由 Chat/analyze 与 Execute 共用的 [providerAnswer.ts](../src/lib/runtime-v2/providerAnswer.ts) 检查：只接受当前 Run 最新已结算响应，不能跨过更新的模型失败、工具/验证结果或子任务交接复用旧报告；有未完成动作、协议诊断、残缺调用或原样重复的工具过程说明时不能成功。analyze 已产生合格父线程答复但仍有活动 child 时，该正文只作为 controller 的 join 候选；先 join，再从新交接证据重新生成父答复。`subagent.handoff_applied(source=provider_result)` 只在精确引用当前答复的 `eventId` 时不使这份答复失效，其他新交接仍使旧答复失效。展示清洗之前规范化显式动作信封；不支持或残缺的标记保留为可恢复诊断，不能只留下正文后伪造最终回答。此门控检查协议与来源，不以关键词、字数或第二个模型冒充答案质量证明。

接受 canonical final 的公共投影同时把已完成的 Harness marker 同步到全局崩溃观测存储；只读策略不能只更新 Session 内标记、留下全局 `running` 并在下次启动误报中断。同步复用精确 run/session/turn/instance/startedAt 与活动 action/parent 归属保护，不能覆盖其他代次；启动消费者不另行裁定 Runtime 是否完成，也不删除真实历史诊断。

展示文本去重只在同一 canonical 事实边界内成立。新的命令、工具或验证回执、provider 响应与本 Run 的其他事实必须允许同文投影再次同步现有视图；纯 `projection.published` 不推进该边界。工具卡片的完成状态仍由精确 Turn/Run/command 回执派生，不能等下一段不同措辞或最终答复才结清，也不能从展示文本推断执行成功。没有新事实的重复投影继续幂等合并。

直接 Execute 的已记录执行契约由 core 唯一解析和回放；工具声明与接纳仍由 Store adapter 负责。完成要求覆盖契约中全部非 preserve 目标。修订沿用同一 Turn 内持续获准且版本仍有效的文件修改回执，每项声明验证须在当前契约和最终修改边界之后通过。同一项采用独立身份与最新回执，独立验收失败不覆盖其他项目的通过记录。Runtime 使用契约原命令与工作目录执行尚未尝试的有限命令。没有契约的历史或简单 Execute 继续遵守原有验收规则。

Web 工具的代理 HTTP 成功不能证明源站成功：Jina fallback 保留原始失败、代理状态和可观察源站状态；源站状态不能确认时正文仅作未核实上下文，不产生成功来源证据或续租。Bing 解析使用结果标题链接并解包真实目标 URL；历史跟踪 URL 也按真实目标比较版本。外部搜索结果的语义相关性仍需模型核对，Runtime 不使用语言、站点正文关键词或金融问题特判。

终态投影是可恢复事务：`run.completed` 保存精确 final projection，随后提交 `projection.published` 和 `turn.completed`。只读恢复补齐缺失步骤，已有步骤按 projection ID 重放，不追加第二个终态或最终消息。


### 2.1 跨模型统一协议，而不是统一思考过程

Qwen 一类模型可能返回很长的 reasoning，Gemma 一类模型可能很短或不返回同形字段；
不同 provider 也可能把正文、reasoning 和 tool calls 编码成不同增量。这些都是 adapter
需要规范化的**模型输出差异**，不是 Runtime 生命周期差异。

Runtime 只统一以下可观察事实：

- 标准化后的 tool call、参数、执行结果和幂等身份；
- 当前 phase、权限、目标版本、mutation boundary 和 validation receipt；
- provider 请求能否继续、是否存在真实硬边界，以及最终结构化 outcome。

Runtime 不得把以下内容当作进度、授权或终态事实：

- reasoning 的长度、是否存在、标签名、措辞或内部推理步骤；
- provider 正文声称“已经理解”“应该完成”或“无法继续”；
- 某个语义 oracle 对第一次修法的主观优劣判断。

因此跨模型兼容必须发生在 provider adapter：按能力协商 native tools、文本信封、
streaming、reasoning 字段和输出上限，再统一投影成相同的工具协议。provider/protocol
身份可以在 adapter 内选择真实 wire format、URL 和专有请求字段；禁止用它改变 Runtime
phase、重试次数、读取权限、验收或终态。也禁止按模型名称、“重思考/轻思考”分类或特定
正文格式改变读取—修改—验证循环。reasoning budget 是请求边界的资源参数，不是 Runtime
策略；没有 reasoning 字段不是协议失败，reasoning 很长也不证明任务取得进展。

上下文只能保留 provider 为紧邻下一次响应所要求的 reasoning continuation。旧工具组的
隐藏 reasoning 不得提升为 system message、任务证据或项目记忆，也不得随源码 workset
持续累积。真正需要跨轮保留的是原始目标、标准 assistant/tool 对、当前源码证据、修改
与验证事实。

验收必须分成两条互不越权的通道：

1. **协议收敛（Runtime 必须保证）**：在权限内完成合理的 inspect → edit → verify，
   失败后仍能继续选择工具，并以结构化事实得到 truthful `success` 或 `partial`。
2. **结果质量（评测指标）**：实现是否是最佳方案、解释是否理想、语义 oracle 是否满意。
   它可以指导下一次产品改进或用户的后续 Turn，但不能生成模型专用补丁、无限修正循环，
   也不能把已经有真实证据的安全结果伪造成协议失败。

这不放宽安全或完成真值：没有覆盖验收条件时仍然只能是 `partial`；但当结构化证据已经
覆盖用户条件时，即使写法不是评测器偏好的最佳实现，也应结束当前 Turn。用户针对不理想
结果再发新指令，是正常 Agent 工作流，不是 Runtime 需要在单轮内消灭的模型差异。

## 3. 唯一所有者

| 事实 | 唯一所有者 | 允许的输入 | 禁止越权 |
| --- | --- | --- | --- |
| Turn/Run 身份与终态 | Runtime v2 controller/checkpoint | admission、结构化事件、硬边界 | UI 文案、模型正文、动作次数决定终态 |
| 模型消息与 tool-call 协议 | provider adapter | 标准 `assistant.tool_calls -> tool` 历史、provider 能力 | 用另一个有损摘要替代真实工具结果 |
| 工具是否可见与可执行 | 同一个 authority resolver | phase、permission、scope、consent | “已暴露但执行时另行拒绝” |
| 文件修改 | 父智能体 + mutation preflight | 当前版本读取、用户/WorkPlan scope | 子智能体写入、陈旧读取授权修改 |
| 验收事实 | validation receipt / evidence ledger | 最终 mutation boundary 后的匹配验证 | 任意 build、服务启动或 provider 声称完成 |
| Session 持久化 | 强类型 snapshot builder + Rust CAS | 白名单 canonical state | Store 展开、递归 snapshot、未知字段透传 |
| UI 状态 | canonical runtime projection | structured events/outcome | 从“完成/失败”等自然语言猜状态 |

## 4. 上下文、内存与文件读取

这三个概念不能混成一个固定字符常量：

- **模型上下文上限**：由 provider 报告的模型能力或明确配置形成硬上限。空闲内存不能让模型获得超过自身能力的 context window。
- **模型单次输出上限**：与输入 context window 分开处理。只有语义明确表示硬能力的 `max_output_tokens` / `max_completion_tokens` 等字段才能限制生成；通用或 OMLX 状态中的 `max_tokens` 可能只是请求默认值，不能冒充不可突破的能力上限。adapter 必须按真实协议区分二者。
- **设备内存容量**：是本地请求的资源压力信号。它可以在可靠模型上限内调整本轮可用预算、并发和压缩时机，但不能凭一个假定模型尺寸制造上限。
- **本轮输入预算**：模型上限减去输出、工具 schema、系统说明和安全余量。压缩只应在估算输入逼近这个预算时发生。按实际保留的源码窗口计算说明占用，下一批读取无需为可移除的历史窗口预留空间。
- **文件读取窗口**：从本轮剩余输入预算派生，并受文件工具的绝对安全上限约束；不得再为 Execute、Plan 和 child 分别硬编码不同的小窗口。

大文件读取的完整性契约是：

1. 返回内容与 `returnedLines`、`returnedChars`、`nextStartLine` 必须描述模型实际收到的同一批字节，任何后续层不得静默二次截断。
2. 当当前判断需要全文件语义时，模型按 `nextStartLine` 连续读取，runtime 记录同一版本的 coverage；当只需报错行、符号或局部调用链时，应读取精确窗口或使用 AST/引用工具，不能机械读取整文件。
3. 超过单次上下文容量的文件不可能“全文同时在场”。旧窗口只能在明确的预算压力下压缩，并保留路径、版本、范围和需要复读的信息；修改前仍须取得目标的最新精确字节。
4. 分页续读以新的 `start_line` 为推进事实。如果 provider 沿用了上一窗已经过期、且小于新起点的 `end_line`，runtime 将它视为未提供结束行并返回从新起点开始的正常有界窗口，而不是静默折叠成单行。
5. 同一次 provider 响应并行选择多个 `read_file` 时，这批读取共同分享本 Run 的单次读取窗口；不得让 N 个并行调用各自占用完整窗口，把输入预算放大 N 倍。分配后的每个结果仍须返回精确字节、版本、范围和 `nextStartLine`，模型随后只续读与当前判断相关的缺失范围。
6. `read_file` 使用独立的无损源码结果通道，明确绕过通用命令结果 decoder 和 `.trim()`：普通行窗口保留 CRLF 与文件末尾换行；空文件是带版本的 `0-0` envelope，不能被替换成提示文案。
7. 超长单行以 zero-based、end-exclusive 的 `returnedCharRange` 和 `nextStartChar` 续读；相邻 `start_char + max_chars` 窗口必须能逐字重组。任一未完成字符窗口报告 `returnedLines=0-0`，在完整覆盖前不得形成 materialized mutation coverage 或写入授权。
8. `run_command` 不是文件分页器。

### 2026-07-29 能力审计

`read_file` 对工作区内超过 800 行且具备可用结构的无范围读取可以返回独立导航结果。显式选取源码窗或符号后，才产生带版本的精确源码结果。导航目录、符号候选和目录骨架没有源码覆盖、委派源码证据或写入授权。已声明的窗口、恢复精读和同版本续读沿用源码窗口协议。

已经接线：

- `read_file` 对大文件返回显式窗口元数据；`max_chars` 会约束实际返回字节。
- Runtime v2 主线程只有一份 canonical transcript：标准 assistant/tool 对与 workspace、WorkPlan、child handoff system anchor 共存；不得恢复 `modelContext`、evidence digest 或另一份按条数/字符截断的内容副本。
- `submitRuntimeRunner` 在 admission 后只解析一次 `RuntimeContextBudget`；Execute、Plan、Chat 和 child 共享同一个不可变对象。
- 本地 Run 只有在 provider 同时报告所选模型的 context 上限且确认模型已加载时，才可在显式配置之上扩展；当前可用内存可以在该硬上限内降低容量。探测失败回退配置，不阻断 Turn。
- 云 Run 保持 provider-managed context，不套用本机 KV 内存估算。
- 完整请求（消息、工具 schema 和尾部指令）未达到本轮输入 token 预算时，保留 canonical 消息原文；达到压力后才选择语义 workset，并按完整 assistant/tool 组回收旧上下文。保留当前目标、最新证据包和尾部 phase authority，不能裁短工具或源码正文后仍沿用原版本的完整读取授权。实际源码可见性和尾部授权说明必须依据最终发出的内容；同请求恢复也遵守此预算与保真边界。工具输出追加到后续请求、按上下文压力管理历史的参考见 [Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/)。
- provider 的活动源码 workset 与 canonical transcript 分离：同一文件为获得完整语义而连续分页的窗口全部保留；跨文件为每个不同的语义桥保留最新前驱，使 caller→controller→view 链不会被裁成一条边，同时避免一个高频标识符把整个项目档案拖入每次请求。无关精确回执留在 ledger 中供缓存重放；最终仍由同一个 Run input-token budget 裁定，不使用固定文件数、轮次或模型名分支。
- 同一 mutation boundary 内，如果模型显式缓存重放多个已被 workset 逐出的 same-version 源码，这些路径的真实原始 receipt 必须收敛进同一个受 Run input-token budget 约束的恢复工作集。不得在 A/B 文件之间交替逐出和重放，使多文件任务永远无法同时获得修改上下文；replay receipt 本身仍不产生新证据或 mutation authority。
- Runtime 计算 materialized source、coverage 和 mutation lease 的 decision view 是一次请求的精确 wire payload。该请求必须标记为 caller-owned，provider adapter 不得在 gateway retry 时静默再截断或 aggressive compact；若精确 payload 无法发出，应把原始 provider 错误留作可恢复请求证据，不能根据未到达 wire 的源码授予写入。稳定的目标、规则与工具回执保留为请求前缀，当前决策 authority 与协议说明放在证据之后，不插断 assistant/tool 配对。只有 adapter-owned 的旧 Chat 请求可以继续使用 adapter 自有压缩。
- Execute、Plan 和 child 的 `read_file.max_chars` 从同一个 Run 预算派生；`__raw` 只用于运行时版本哈希，不进入模型上下文。
- child 继承同一 Run 的上下文预算，但单个 provider 步骤的输出额度不得直接占满整个 Run：当前与父 Execute 请求一样封顶 8192 tokens，缺少预算事实时回退 4096。该边界只限制一次生成，工具结果后仍可继续下一步，不是 child 或父任务的总耗时/总输出截止。
- Execute、Plan 和 child 对同一 provider 响应中的并行 `read_file` 使用同一批次计数，共享上述 Run 窗口。它只控制本请求返回量，不改变模型硬上限，也不妨碍用 `nextStartLine` 对同一版本继续分页。
- `load_skill` 的显式读取同样分享 Run 窗口，不能用固定 32 KB 下限抬高小模型或并行批次的额度。显式加载应填充预算允许的精确源码窗口，而非固定停在第一个小节；初始提示中的技能激活仍使用紧凑前言和章节索引。引用文档拥有独立版本，首次加载省略 `expected_version`，后续沿用该引用自己的 `readTarget`。
- 全局技能目录通过 `load_global_skill_package_catalog` 在单次请求中完整验证技能包一次，再核对每篇返回文档的哈希；不得为每篇入口重算整包，也不得用跨请求永久缓存跳过篡改检查。本机外部技能资源只通过原生发现登记的入口身份读取，拒绝越界和资源链接；发现、加载及来源优先级均不授予脚本执行权或工作区写权限。
- 本机发现的个人及项目 Skill 默认只显示在候选库，用户添加到 MAIN 后才可进入新执行的技能目录。偏好只保存入口路径引用、全局/项目作用域和自动/仅手动/停用状态；项目选择覆盖全局选择，项目自带技能只接受本项目选择，未添加及停用项不能被 `$skill` 绕过。只对已准入的条目做同名优先级处理，源技能的禁止隐式调用策略仍有效。偏好在 Run 接纳时冻结，面板修改从下次启动执行生效，不改变正在运行的 Run；不改来源 Agent 的文件。
- 本机技能的 Codex、Claude、Gemini 及其他来源总开关独立于逐技能选择。关闭来源后，原生发现跳过其标准根目录，前端目录、工作区发现回退和 `$` 菜单仍执行同一来源筛选，显式名称及引用也不能绕过；已有逐项选择保留，重新打开来源可恢复。来源设置在 Run 接纳时快照化，运行中目录不变；来源开关不影响用户单独安装的技能包、自定义规则或模型供应商配置。
- 输入框的 `$` 技能菜单沿用同一准入目录，向用户展示自动和仅手动条目，不能显示未添加或停用项。唯一名称插入 `$name`，重名或不适合作为单词的名称使用精确 `$s:<ref>`；同一引用不能同时按普通名称激活另一技能。菜单只生成显式选择文本，不授予新的工具或路径权限；提交时仍按实际工作区重新接纳。查询在当前候选中本地过滤，工作区、会话或启用选择变更会使旧异步结果失效。
- 子任务启动回执将可直接传给等待工具的任务 ID 与权限说明分开。等待只接受唯一匹配的完整活动 ID 或完整旧 scope key。任务报告的交付与证据采纳分别记账。
- child handoff 也从同一 Run 输入预算派生：按目标路径从 canonical transcript 与 ledger 选取当前 mutation boundary 的相关父上下文；源码窗口整条纳入或明确列为 omitted，不能截成伪完整代码，也不再固定截取“最后六条、每条 2400 字符”。
- `modelLaneCoordinator.ts` 控制本地父子模型请求的重叠准入，`localConcurrencyEstimate.ts` 用可用内存、保留量及上下文估算本地上限。总上限为 8 个模型请求，包含父请求。活动配置可通过 `maxActiveRequests` 选择上限内的基准容量，本地仍逐次检查重叠准入。
- 自动并发从一个父请求和一个试探性并行请求起步。macOS 内存压力正常时，即使可用字节估算偏低也可尝试一条子流。系统警告时暂停新增并发，严重时优先中止最新子流。无法取得系统压力等级时用可用字节和请求预算判断，无法取得有效内存样本时不发出新的并行请求。云端不读取本机内存。
- 两个在途请求同时产生正文、推理或工具增量才证明重叠。并行期间每两秒采样，连续健康观测后用实际可用内存降幅校准同一通道的后续并发估计。系统内存变化可能包含其他进程的影响，单路成本估计保留 512 MiB 下限。估算仅用于调度，不授予新的工作区权限。
- 本地 Run 复用上下文预算的内存采样。内存快照四秒后过期，单独运行的父请求也能刷新。遇到 OOM 或服务并发拒绝后，冷却结束时可重新提供一次试探机会，实际发出请求前再次检查。跳过、探测失败、运行中断及服务拒绝分别记录。
- 只有明确的容量事实会收缩当前 lane：OOM、HTTP 429/明确并发限制或本机内存压力。连接重置、gateway/stream timeout、长 reasoning 和“暂无可见正文”只是该请求的 transport/协议事实，不得把 provider 并发能力错误降为一。真正收缩时优先释放最新子流而不是中断主体；收缩为串行后不再向后续 provider decision 广告 child 容量。

明确限制：

- 旧的 `modelDiscovery.computeDynamicLocalContextLimit()` 依赖猜测模型体积且没有生产调用方，已删除；不得恢复这种“猜模型、再扩大上限”的旁路。
- Settings 的滑块/内存展示是用户配置与说明，不是运行中的第二预算所有者。
- provider 未报告能力或未确认所选模型已加载时，runtime 绝不猜测更大的上限；因此这类 provider 只使用用户配置。
- 自动并发需要观察实际请求的模型进展重叠，空闲内存用于本地准入与估算上限。产品名称、模型对并发的自述和原始流量到达均不具备这种证明力。
- 设备内存估算是容量保护而非精确 KV 分配器；provider 仍可在请求时返回真实容量错误，后续应把它作为新的资源事实处理，不能静默截断正文。
- 单次模型可见读取仍有绝对窗口上限。需要全文件语义时必须沿同一版本连续取窗，而不是提高常量或把文件偷偷裁成摘要。
- reasoning 的专有请求字段只属于 adapter。OMLX 的 `auto` 不发送正向 reasoning 覆盖，保持所选模型声明的默认行为；只有 `explicit` 才依据该次请求的真实输出上限派生 hidden-thinking budget，`off` 用于关闭 thinking 的有界恢复。Execute、Plan 和 child 共用这一 adapter 规则，未知 endpoint 不接收这些字段；Runtime 只消费规范化后的 reasoning-toggle 能力来处理 reasoning-only 的长度截断。
- 普通来源读取（包括 Skill 的引用文档）只增加证据与可见源码范围，不得单凭 `source_only_frontier` 覆盖已配置的 reasoning。没有真实动作窗口或恢复边界时，请求保留配置值；来源可见也不产生写入义务。
- [单次决策的输出预算](../src/store/runtimeV2/executionProviderRequestPolicy.ts) 受当前 Run 的输出额度和请求类型约束。普通请求显式传 `reasoningOnlyCharLimit: null`，省略会启用适配器默认限制。支持切换推理的本地模型在自动模式下执行带工具的 Execute 或 Validate 时，连续 60 秒只有推理、没有正文或工具进展，可在当前决策关闭推理重试一次。普通执行进入下一次决策时恢复原配置。批准计划和同一编译诊断已有的恢复范围保持独立。原生批处理按工作区、工程、编辑器版本和完整诊断识别重复结果。连接中的编辑器仍核对实例。诊断相同只影响进展反馈和恢复，不构成通过。
- 只有要求结构化动作的父执行请求保留单独的推理字符保护。客户端字符保护必须以 `clientStopReason` 表达，不能伪造 provider 的 `finishReason: length`；同一终结帧中的真实 provider 原因优先。父执行、Plan 与 child 消费同一输出受限判据，并在反馈中区分客户端保护与 provider 截断。[executionProviderRequest.ts](../src/store/runtimeV2/executionProviderRequest.ts) 根据真实停止原因和 adapter reasoning-toggle 能力做有界恢复；无工具恢复要求完整回答，有工具只读恢复保留读取与回答选择。取消及传输空闲超时保持原样；传输仍有字节不等于语义在推进。不得要求不存在的工具动作、重复同一失败上下文，或把单步输出边界投影成 Turn 超时或任务失败。

## 5. 项目基线不是会话记忆

跨会话项目理解应拆成两个不同事实层，不能把一次模型总结当成永久大前提：

1. **项目基线**是可重建的结构事实：工作区身份、manifest/lockfile、用户维护的项目规则、脚本、语言与依赖事实、关键目录，以及每项事实的来源和内容哈希。
2. **任务证据**是当前 Turn 的版本化读取、mutation 和 validation receipt。它随源码变化失效，永远不能被项目基线替代。

项目基线的正确生命周期：

- 每个 Workspace Turn admission 做快速、确定性的 anchor 与浅层拓扑扫描，不用模型阅读全文，也不等待全仓库索引。
- instructions 与 baseline 共享同一次 read-through；baseline 以 schema/parser version、canonical workspace/VCS identity、anchor、topology 和 facts fingerprint 标识，不依赖 mtime。
- 本 Run 内 parent、Plan、Execute 和 child 接收同一份冻结基线；它不进入 Session/checkpoint 持久化。下一 Turn 从当前工作区重新构建，再按任务用 repo map/AST/文件工具读取具体源码。
- 用户维护的 `.MAIN/steering`、`AGENTS.md` 或等价项目规则保持独立权威；自动 baseline 只能作为非权威事实引用，不能静默重写人工规则。
- 失败历史、模型推断、临时路径和“上次这样修成功了”不能成为无条件全局记忆。只有带 workspace、目标、版本和验证 provenance 的事实才能跨 Turn 复用，并在来源变化时失效。

当前能力审计：

- Rust `SessionMemoryStore` 只有在调用 `load_session_memory` 或 `record_session_failure` IPC 时才会创建或更新 `.MAIN/memory/session_memory.json`。生产端目前只在检测到应用未正常结束的旧 Run 时直接调用 `record_session_failure`；`load_session_memory` 没有生产调用方，文件内容不会进入 Execute、Plan、child 或 Chat 的 provider 上下文。因此删除旧文件不会改变当前执行能力，也不能把“无旧文件回放”解释成记忆已经重建。
- 该旧 profile 仅凭文件存在推断构建命令，并会累积自由文本失败/反思，不满足来源、版本和失效契约。不得直接注入 provider 上下文。
- 工作区 `AGENTS.md`、`CLAUDE.md`、`AGENT.md`、`.MAIN/rules`、显式 active instruction skill，以及 `.MAIN/steering` 中 `inclusion: always` / 已知路径匹配的 `fileMatch` 规则，已收敛到同一个 `ResolvedInstructionSet`。每个 Turn 在 Run admission 前刷新一次，随后把带 source provenance 的完整文本冻结到 Runtime v2 admission context；父线程和之后启动的 child 使用同一快照。
- 上述规则同步与会话压缩互相独立；旧 `session_memory.json`、provider 总结和 conversation summary 都不能填充这个字段。当前生产路径为避免借用另一个工作区的 UI 投影，规则刷新失败时会让本 Turn 使用空 instruction snapshot，并继续通过普通源码工具安全读取；它不会把一次可选 bootstrap I/O 失败升级为终态。未来若缓存最后成功快照，必须绑定 canonical workspace identity、来源 hash 与新鲜度，不能直接复用全局 UI 状态。
- repo map 目前仅在模型调用 `repo_map_*` 工具时构建，且调用会重新扫描；它是按需代码检索，不是 Session bootstrap 项目基线。
- 每个 Workspace Turn 现在都会尝试取得带 manifest/lockfile、规则 source hash、声明脚本与浅层 topology 的 typed baseline；只读策略已有合法 admission baseline 时直接消费该快照，不再强制生成第二份全局骨架，具体缺口仍可按需安全读取。构建失败时该分支为空并回退到 legacy shallow workspace tree，不影响已成功解析的 instructions。规则 source 原始 hash 不一致时也只丢弃 baseline。
- `/init` 是显式、可审阅的本地命令：它可创建根 `AGENTS.md` 或用 `--refresh` 重建唯一托管区块，但不自动把每次源码 mutation 写回 Markdown。普通项目事实的新鲜度由下一 Turn 重建的 baseline 提供。

### OpenCode 公开实现的可采用边界

OpenCode 的公开实现提供了一个有价值的对照，但不是可直接复制的补丁：

- [`/init` 与 Rules](https://opencode.ai/docs/rules/) 扫描重要项目文件并创建或更新可审阅、建议提交到 Git 的 `AGENTS.md`；它不是后台自由文本记忆。
- [`instruction.ts`](https://github.com/anomalyco/opencode/blob/dev/packages/opencode/src/session/instruction.ts) 从明确来源解析项目/全局规则，并在读取子目录文件时按路径补充附近规则。MAIN 可以采用“来源有序、按路径懒加载、每个 Turn 去重”的边界，不能让模型总结成为规则权威。
- [V2 Compaction](https://opencode.ai/v2/docs/compaction) 明确区分 durable session、lossy checkpoint 和 instruction synchronization：压缩不删除历史，也不把历史摘要提升为新指令。MAIN 的 checkpoint、项目规则和任务证据同样必须分层。
- OpenCode 将 child 建模为有 `parentID`、独立 history 和明确 permission 的子 Session，完成后交回 parent。MAIN 使用 lane 探测、互斥写入范围、父线程 join 时校验与顺序提交，以及结构化 evidence handoff。 [OpenCode 公开实现](https://github.com/anomalyco/opencode/blob/dev/packages/opencode/src/tool/task.ts)

采用 OpenCode 参照后，MAIN 的最小方向不是“再加 Memory Store”，而是：

1. 项目规则是用户可读、可版本控制的 instruction source；
2. 可重建结构事实来自带 hash 的 deterministic baseline；
3. 会话摘要只帮助续接，不授权修改或验收；
4. child 继承同一 instruction snapshot，并从当前任务证据开始工作。

## 6. 子智能体边界

- `subagentPreference=preferred` 允许模型自行决定是否协作。工作区的普通 Execute、Analyze 和 Plan 请求在读取权限、并发槽和运行余量允许时提供 `spawn_subagent`。独立只读调查只需指定目标与窄范围的工作区相对路径。Execute 的可选协作建议随本次可用的工具和名额显示，不写入常驻系统提示。用户明确要求或禁止委派的约束仍在。实施开始后收起初始调查清单和并行调查建议。子任务结束后只跟踪实际交接与采纳。子任务可以自行收集证据，父模型按需补充成功标准和分工。直接 Execute 的已提交单文件审查和其他版本化候选作为建议提供，由模型选择是否调用。协作开关随本轮准入快照保存，只有用户的显式强制指令可产生 `subagentRequirement=required`。
- 新调查按父 Run 和主要路径去重。改名、调整辅助路径、扩大到父目录或省略 `evidence_refs` 均不能绕过已分配范围及版本化证据校验。普通只读委派只需 `required_paths` 和 `objective`。子任务类别和文件权限独立于版本核对。已有父证据不会把普通探索升级为正式评审。只读任务按主要路径和已知版本去重，任务名称与调查类别不参与文件归属判断。普通子任务的工具结果摘要不代表源文件字节版本。每份只读路径列表去重并以换行连接后最多 4,000 个 UTF-16 码元，单路径最多 1,024 个。决策提示可以列出部分示例，发起请求的证据快照和实际分配的路径必须完整保留。显式写入任务仍限已授权范围内至多 6 个路径，模型自行提出的实现任务仍限单文件。超限时按错误码反馈当前上限，界面不依据命令文字或参数数量猜测失败原因。一次调查可以包含已读文件和未读文件。已读部分从发出调用的请求按路径匹配证据，再按当前记录和磁盘版本复核。未读部分仍按子任务的实际只读权限收集证据。若指定父线程的工作路径，仍核对范围和版本。显式引用仍需完全匹配。契约审查启动时复核当前契约、互不重叠的待办及实际文件版本，交接时只采集子任务自行读取同一版本所支持的建议性发现。父线程需要结果时，在 `wait_subagents` 点名子任务与依赖动作，收口时释放其他可选任务。采用仍需引用精确证据 ID，验收继续使用原有边界。模型提案和已有契约审查按原任务身份恢复，旧版无契约自动派发的未完成任务继续取消。
- Plan 中尚未满足的 `required` 协作只开放精确 `spawn_subagent` 获取面。若该 provider 请求在 child admission 前超时，runtime 只允许在同一真实 discovery/native surface 上重试一次；两次失败由配对的 durable `request_model` command receipt 计数，冷恢复不得续租，也不得谎称已切换到 synthesis/structured transport。第二次超时以专用 `blocked` 原因有限收口；容量不足、provider 超时和用户取消必须保持不同事实。
- `explore`、`review`、`validate` 只读 child 适合并行调查。`implement/write` 需要实施契约、已批准 WorkPlan 或明确修正授权。调用指定 create/modify/delete、具体方案、成功标准和互斥的精确文件目标，并满足当前路径和操作的源码要求。
- 自主委派的实现任务要求原始模型请求已开放写提案。每个提案只分配一个未完成的契约文件或已批准计划中依赖已满足的文件。模型须明确选择 `implement/write`、操作、路径、具体修改方案和父线程独立工作。仅在唯一匹配单文件项时可沿用该项的验收标准。读写受限或要求逐次审批的任务不开放自主实现。建议分工不授予权限。
- 自主选择启动的写任务使用受管写任务的锁和汇合流程，不带可在收口时丢弃的只读 `proactiveKey`。调度和提交均检查当前操作与范围。某项提交抛出异常时保留其他任务已确认的回执，要求父线程复核该项实际文件，不能用暂存结果证明落盘。
- 父子线程通过任务说明、实际权限和有界上下文交接。指令、实现计划、验收条件和交付要求在调度时保留完整文本，统一受请求预算约束。调度回执和活动任务说明显示实际授予的只读权限或暂存编辑权限。路径列表不能截断目标。子任务可获得原始目标、验收条件、已批准 WorkPlan、相关父证据目录、当前范围内的完整版本化源码窗口和同一份 workspace instruction snapshot。子任务看到的父级证据编号带有 `parent:` 前缀，归档时仍用原编号。单独的序号不能把父证据附到子任务的同号引用上。子任务可引用的父级源码证据以实际送达的同路径、同版本正文为准。证据目录和路径不能替代正文或授予写权限。交回父线程时，每条引用只展示一份完整内容，持久化记录保留可追踪的证据标识。
- 实现 child 暂存与分配操作相符的修改。父线程在 join 时先校验整个批次的独占范围、基础版本、计划范围、权限与语法，再顺序执行文件操作。预检拒绝会阻止批次落盘。写入开始后的 I/O 异常可能留下已落盘的前缀，需复核当前文件与实际回执才能恢复。活动 writer 锁定重叠路径，最终验证等待相关实现任务汇合。父线程负责整合、验证与完成。
- 普通 child 请求的安全工作工具与普通最终文本能力并存，不预留固定“强制总结阶段”，也不在取得首条证据后撤掉工具。只有普通 final 显式引用子任务真实新证据或明确交付给该子任务的版本化父证据时，runtime 才记为 `completed`；未形成合法报告则按已有新证据诚实交回 `degraded/failed`，不再强制下一轮调用报告工具。`finishReason=length` 保留为 `output_truncated`，半截调用不得执行，截断正文不得成为合法报告，也不能被误判为工具能力缺失后换协议重放。child 使用同一 Run 准入的单步输出额度，没有报告专属 4096 上限。继承父证据单独保留 provenance，可以支持 review finding，但绝不计入子任务新证据、交付、采用或验收数量；runtime 不代填 finding 或 citation。
- 子任务已有新证据时，若普通决策触发输出限制且仅生成推理，没有正文、动作文本、工具流进度或协议异常，支持关闭推理的适配器可从上一个完整观察恢复一次。原生只读审查若在推理后已开始生成普通正文，服务端因长度截断，且没有工具调用、工具标记、工具流进度或协议异常，也可共用这一次恢复机会。两类截断分别记载，残稿不能进入历史或交付。沿用该子任务的协议、工具、单步额度和截止，重新申请模型通道并独立记录用量。只在这次决策及其引用修正中关闭推理。取得新动作后恢复默认设置。连续截断只恢复一次。取得新进展后可再次恢复。取消与资源中断保持各自的处理方式。
- 带 `[BLOCKING]` 或 `[ADVISORY]` 的每条发现须在本行引用实际证据。标题或另一条发现的引用不能代填。两次有效进展之间允许一次引用修正，仍缺少引用的报告不能交付。
- child 对成功自读文件的完整路径引用可作为既有版本化 receipt ID 的别名；目标有版本歧义、读取失败、路径仅局部匹配或仅来自继承上下文时不能推定引用。交接保留完整报告和证据列表。报告校验比较字段语义，不依赖 JSON 对象键顺序，确保 Rust/SQLite 往返后仍可按同一 ledger 重放；来源身份合法不等于结论已被来源证明，父线程仍负责审阅。
- 新交接在 `subagent.handoff_delivered` 记录当前父 Run 内按调度顺序确定的 `citationPrefix`。例如 `B.F3` 指第二个任务原报告的第三项发现。后续批次、返回次序、过滤继承证据和恢复均不得改号。短号只关联该项中子任务自产且已交付的证据。旧交接没有前缀时仅识别完整证据 ID。
- Analyze 与 Execute 仅从交付后的父响应、命令或最终投影中识别明确引用。采纳回执保存完整证据 ID 和首次引用的 `findingRefs`，重放必须按来源事件重新核对。多条发现可以共享证据，同一发现在后续投影中只计一次。不得按摘要相似、残缺编号或注入的上下文推断采纳。短号不授予审查处置权限，Plan 的正式采用仍只认封存的完整 basis。
- child 原生工具调用在 identity、scope 和执行前必须走父线程相同的 advertised-schema normalization；未声明参数和等于 schema 默认值的可选参数不能让同一读取伪装成新动作。若不同参数实际返回同一 `target + output version`，第一次语义重复给出纠正回执，下一次仍命中该关闭观察则立即以 `closed_observation_loop` 降级；真正不同的源码窗口仍是新 evidence 并清空该关闭集合。这不是固定轮数限制，而是结果已经证明无新信息后的幂等边界。
- child 取得**新证据**但未形成合法报告时记为 `degraded`，UI 显示“已降级由主体接管”；只有继承上下文但没有合法报告，或根本没有新证据时记为 `failed`。父任务取消时为 `canceled`。这些状态都不能制造验收事实。
- child 同样没有总耗时截止。只有连续步骤重复、越权、失败或没有产生新证据时才启动 10 分钟恢复停滞租约；同批结果中有新证据就清零，包括同一源码版本上的新行区间。在途请求不会被该租约中断。停滞后 child 以 `degraded/failed` 交回父线程，避免父任务最终 join 永久悬挂。
- child 失败原因必须按事实投影：只有继承到有限 `lifecycleDeadlineAt` 且确实到点（或收到专用 deadline abort）才能写“显式生命周期截止”；普通 provider/协议失败不得用 deadline 文案掩盖。未提供父 deadline 时其值为无穷大。
- 子智能体 `degraded/failed` 后父线程继续当前目标。首次有效调度与交接是编排进展，合法 join 等待不得计入父线程无进展租约；即使交接没有新证据，父线程仍须获得接管机会，重复交接不能续租。这些边界不创造来源或验收事实；只有 `completed` 且报告引用真实 evidence 时才是成功的协作结果。同一 provider 决策中的 spawn 与独立安全读取保留原顺序，并分别经过 durable command fence；join、写入和验证等可能提交效果的动作仍隔离。
- 协作容量、派生总量和 active/failed 投影必须按同一 parent Run 隔离。child 活动时，如果父线程的最新决策只重复已经关闭的动作，调度器必须直接 join 现有 child，而不是继续占用共享 provider lane 重试父请求；child 结果到达后父线程再从新的证据边界继续。
- lane 容量只限制实际 active provider 请求，不是父 Run 的 child 任务总配额。合法独立任务可进入既有 dispatcher 队列，queued/running 或历史 terminal job 数量不得与当前并发容量比较后拒收；兼容字段 `maxChildRuns` 的生产值仅由并发观察派生，不能作为独立 total budget。实际 HTTP 开始仍须经过同一个 lane acquire 的 first-token、内存和并发门；scope 去重、互斥写范围、父权限、取消和共享生命周期保持原权威。
- 子智能体面板区分当前可准入容量、显式配置和已经观测到的重叠数量。当前只能串行时显示零子请求并发。自动 lane 允许重叠且尚无确认结果时显示探测状态。子请求容量从总容量中扣除父请求槽位。

## 7. 验收与 UI

- 直接执行只要求查阅网络资料时，可用已授权的真实搜索结果或网页正文支撑本轮回答。明确要求搜索、指定网址或旧记录绑定的具体工具仍需对应回执。失败的探索查询保留在活动记录中，后续有效来源可满足普通查阅要求。仅有备用来源时应说明未完成的指定操作。缺少必要证据时，下一次请求携带 `webReadGap` 指明缺口。若该请求仍只有完整文本且没有补充证据，按实际情况交付部分结果或报告受阻。没有可用来源时不得将未核实的回答投为结论。
- 只有静态文件检查且 Unity 编译错误全部位于已交付目标之外时，允许模型复核同一文件的多个实现。发现遗漏可按原权限修正，修改后重新检查当前版本。若模型已经给出结论，保留失败的编译和附加工具记录，本轮最多交付部分结果。
- Plan 根据最近一次新证据或待修诊断减少之后的记录判断是否停滞。重排同一批错误或改写说明不能获得额外修复机会。已批准计划只在本批动作、修改目标、必需验证和评审都已处理后才能自动结案。
- 同回合修复遵守原有授权、目标和版本边界。阻塞性评审发现尚未解决时，已修改次数不能撤销修复权限。标记修复需引用发现之后仍与当前文件版本匹配的修改，跨文件修复要注明路径。
- 执行清单从当前回合的 `update_tasks`、执行约定或已批准计划生成。显式任务可用 `kind` 和工作区相对路径 `targets` 关联读写回执。清单不授予权限。普通直接执行仍有明确的待改目标时，中途测试通过不能结案。模型可根据新证据用 `update_tasks` 调整清单。完成数与已写入数分列。工具历史保留全部尝试，最终验证只看当前版本。
- 仅改动 C# 源文件时可用 .NET SDK 自带的 Roslyn 和本地项目引用做静态编译。本轮已交付程序集定义或引用的改动时，后续源码也用获准的 Unity 工程验证。上一次编译成功不代表 IDE 项目引用已刷新。修改前基线只用于区分已有和新增错误。自动选择静态编译不构成额外的用户限制。同一工程在原生检查容量内，补充修改后的构建一并核对前面交付的文件版本。删除目标要求原生回执明确确认路径已不存在，缺失字段或随后观察到文件重建会使该证明失效。编译结果仅覆盖当前静态检查，用户要求的行为验证仍要单独完成。缺少依赖或基线不可比时保留未确认项，禁止启动 Editor 时不降级到批处理。
- 跨文件修复只能在当前授权范围内进行。诊断必须来自本轮同一工程的真实编译，写入前重新读取对应版本的诊断行。修复额外文件中的原有错误需有明确的编译修复目标。用户限定的文件范围和已批准计划仍然有效。
- 无额外验收约定的直接执行，只有覆盖全部已交付文件版本的工程编译回执可以作为静态构建证据。显式检查、Console 修复、运行时行为和交互仍需各自的回执。报错全部位于约定目标之外时，允许继续独立检查，保留编译失败及位置，不能据此推断故障原因。
- 冷恢复只从通过所有权、事件回放和摘要校验的记录补齐完整会话中缺失的终态。历史任务目标需要标明来源，不能生成新提交凭证、队列项或工具调用。v5 旧回复丢失内存预算函数时，只有按历史格式复算的摘要完全相同才允许迁移。
- 静态 build/lint/typecheck 只证明对应静态条件。用户可见交互必须由有限测试、browser 或 desktop 断言证明。
- 服务 ready 只是验证前置条件，不是验收。
- **必须保持**：修改后的语法/静态检查发生在用户行为验收之前；任何自动回滚都必须比较版本并且只能回滚本批智能体改动，不能覆盖用户并发或原有脏改动。
- Turn 计时由 exact session/run 的 epoch 时间边界计算。UI 不维护第二套全局 elapsed 真值。
- Composer 的子智能体和自动审批选择是 Session 偏好；发送时新建 Session 必须继承本次快照，发送后不能无故复位。
- provider、tool 和 child 的原始诊断码只进入有界调试日志；用户界面展示本地化的结构化状态与可行动原因，不直接泄露后端错误串或 JSON。
- UI 改动必须验证 light、dark、black、selected、disabled、hover、focus 和 terminal 状态；运行时修复不得顺手改视觉结构。

### 当前验收能力与明确缺口

已经接线：

- 同一个 Runtime authority resolver 生成 Execute 工具面并执行授权；本 Turn consent 可允许 `browser_evaluate`，桌面控制仍保留逐次授权。
- 安装版的 `browser_evaluate` 使用随包提供的 Node 和无头 Chromium。普通直接修复优先使用工程内验收；真实桌面操作需要当前用户明确提出，已批准 WorkPlan 继续按审批范围执行。必需的桌面验收不可用时，Runtime 保留已有改动并说明未验证项。
- 直接 Execute 的 `unity_playmode` 验收绑定工程、源码版本、测试源码、筛选与完整用例名。已打开工程使用匹配的 Pipeline Editor，确认关闭的工程使用匹配版本的批处理。通过需要新鲜报告，且完整用例名及各项通过结果与声明一致。
- browser validation 只有在存在因果关联的 passed assertion，且没有 page/console error 时才算通过；静态 build 不能单独覆盖行为 criterion。
- WorkPlan 明确声明的 `behavioral`、`interaction`、`static` 证据类型必须严格保持。普通 Execute 可以用真实有限验证覆盖未分类条件。项目入口按所属目录、清单版本和当前权限核验，单文件语法检查只覆盖实际检查过的文件。
- 每项失败的必要验证独立保留，不能用另一项检查的成功替代。直接执行中，修正后可按原工作目录重新调度符合条件的有限命令，重新走授权和版本核验。不得从日志拼接命令。缺少工具、权限或修复进展时保留未完成项。
- 普通工作区 Plan 直接进入 WorkPlan discovery，可为真实取舍调用 `ask_plan_questions`，不要求例行访谈。`/grill-me` 与明确的访谈请求进入文档访谈，提交前需要有效答复。访谈只提供决策证据，实施仍使用独立 WorkPlan 审批。
- 普通 Plan discovery 同时保留获准的读取和 WorkPlan 提交工具，读取次数、动作次数或独立 discovery 时钟不足以撤掉读取面。普通 Plan 无默认八分钟硬限。流式 inactivity watchdog 只约束无活动请求，child 生命周期来自显式父预算。
- Plan 的无进展压力从 canonical provider/tool/child 回执重建，只指导改变策略，不因十分钟停滞直接结束为 error；活跃 child 仍先 join。只有调用方明确指定的 deadline 写入 run.started 后可成为父子共享硬边界，compiler 拒绝也不能延长它。已解析且正文非空、但执行结构或验收规范有缺口的候选保存为独立 PlanDocument 草稿，以真实文档回执和结构化缺口结论完成为 partial；它不形成 sealed WorkPlan、子任务采纳或执行审批。无可保存正文时继续协议恢复，工具证据本身仍不能证明计划交付。
- 草稿正文、来源调用哈希、诊断和 derivedFrom 只保存在同一 ledger 的 runtime-owned 保存命令及回执中。保存前后崩溃复用精确输入，已保存草稿不能在冷恢复时提升为 success；“补全验证”创建绑定原稿精确版本的新 Turn，重新取得当前源码证据并通过完整 WorkPlan 校验后才可进入审批。
- Plan discovery/synthesis 在预算内保留同一完整 assistant/tool transcript；只在真实预算压力下删除完整组，保护用户目标和最新反馈。工具实际有界内容随 ledger 持久化，冷恢复不重读概览、不重新编号证据，也不能把旧 checkpoint 缺失正文的元数据冒充源码内容。终态意图先持久化，恢复补齐唯一的 run.completed → final projection → turn.completed。
- Plan 对 child evidence 的 durable adoption 只能从已经持久化成功的 `work_plan.sealed` 中按 `findings[].basis`／`steps[].basis` 精确派生，事件顺序为 `handoff_delivered < work_plan.sealed < subagent.handoff_applied(source=work_plan)`。provider 正文、被拒或被截断的提交即使提到 exact evidence ID，也不是采纳权威；reviewing 冷恢复只可幂等补齐 seal 后遗漏的 receipt。
- 普通副作用按规范化后的 tool+arguments 在同一 mutation boundary 精确拒绝，工具本身和其他参数仍然可用。`read_file` 是 coverage-aware 例外：首次缓存重放后，同一路径、同版本的其他范围只有在该请求范围仍物化于**当前实际发给模型的 decision view** 时才属于“无新信息”；canonical transcript 曾经覆盖过不等于模型现在仍看得到。若有界 workset 已淘汰该源码，允许再次从缓存重放而不访问磁盘。首次 replay 可以返回精确缓存源码；源码仍可见时再次重分片只能返回有界结构化指引，不能附加源码奖励无效读取。durable replay receipt、标准工具对、路径/版本和 mutation receipt 负责恢复关闭事实，但执行拒绝前必须再与当前 decision view 求交，不能只相信 process-local Map 或历史 ledger；成功 mutation 会重新开放新的边界。
- `replace_in_file` 的目标租约正确但 `search_text` 不属于模型刚看到的精确源码时，这是 source-text mismatch，不是 target mismatch。拒绝回执必须只附带当前版本中最相关的有界精确源码片段（不得回显 provider 拟写入正文），并为该目标重新开放一次缓存读取回放；回放后再次关闭，直到出现新的 source mismatch 或真实 mutation boundary。同名声明形成歧义时，定位必须比较后续连续精确匹配并优先真实重同步点，不能因为文件末尾存在相同函数前缀就把恢复片段指向错误副本。这样弱模型可以从错误复制恢复，同时仍由精确匹配、版本化 source lease 和 mutation preflight 共同阻止猜测式写入。
- mutation 租约失败的机器原因必须进入 durable event，不能依赖本地化错误字符串。若一个真实标准读取只因 decision workset 收缩而不可见，且从该读取之后没有任何已提交 mutation 与其目标重叠，纠正视图可以重新物化该原始读取并只为精确 `replace_in_file`／`apply_patch` 建立请求级租约；无关文件的内建精确编辑不会使它失效。任何同目标或目录重叠 mutation 都必须使旧读取失效，replayed receipt 仍然永远不能自行制造 source authority。
- phase reason 必须描述本次阶段内发生的事实：只有当前 `acting` phase 的 mutation 成功才可记录 `mutation_committed`；新 mutation 被拒而历史 mutation 尚未验证时只能记录 `unvalidated_mutation_pending`。历史 evidence 可以要求回到验证，但不能伪装成本次工具执行成功。
- source mismatch 或 parser-confirmed preflight rejection 的最新有界诊断必须跨其触发的恢复读取继续可见，直到成功 mutation 建立新边界。canonical ledger 保存失败 call id；decision view 只投影安全目标、`effect: none` 和工具诊断，必须脱敏旧 patch body，并把该诊断置于 context-budget 保护的尾部。不能让一次正确的 `read_file` 把“保留已有声明、删除损坏片段”等纠正事实淘汰，导致模型重新提交旧补丁。
- 精确重复的安全读取不重新访问工作区：若同一 mutation boundary 已有成功回执，runtime 直接重放原 assistant/tool 结果；provider 同时提出新读取时只执行新部分。失败回执不缓存，成功 mutation 会使全部旧读取回执失效。
- 主 Run 按模型提交的顺序执行一批文件编辑，或一批安全观察与 `run_command`。每项单独审批、验证并记账。后项与已拒动作相同时，仍先处理前面可独立准入的调用。已核实文件内容完全一致或待删除目标已不存在时，记录无需改动的观察。该结果不产生写入证据或源码授权，后续独立项仍可继续。前项失败时，未执行的后续编辑按 `not_executed` 记录，不进入缓存、授权或 IPC，也不计入已尝试的动作。Shell 失败后，独立的知识查询、Skill 读取和已绑定的 Editor 只读查询仍可执行。命令之后的源码读取必须重新观察。文件编辑与读取、命令、子任务调度和汇合分开处理。子任务不继承主线程的批量编辑能力。
- 单文件替换、全文写入、多段补丁与精确删除使用同一组文件工具。可见性仍由请求权限和范围决定。删除及补丁中的移除或移动须逐次审批，删除前重核源版本。纯移动保留原始内容，包括空文件。精确替换、全文覆盖和补丁共用预检时的源内容，原生写入在提交前核对对应版本。预检内容仅传给当次编辑与差异显示，不能授权后续调用。失败后回退只处理仍符合预期的路径，保留并发修改，并在回退未完成时明确报告。同批跳过的调用逐项区分已完成、已拒绝、已可见和暂未执行。首次出现编辑路径重叠时，从该项开始按 `provider_batch_deferred` 告知模型尾部尚未执行。后续修改需要最新版本。多处修改可通过一个补丁提交。
- 同一工程一批文件编辑可以合并自动编译与导入，在这些文件处理完后再观察磁盘，避免编辑器导入提前改变后续目标。必须读取最新编译状态的操作、跨工程检查、原生目标上限、控制台诊断修复和最终结算仍需及时核验。
- 只有实际执行的命令才可能影响工作区。无法确认为只读的 Shell 命令运行后，之前的编译结论和工作区读取缓存需要重新核验。进程非零退出或超时前，已经执行的步骤也可能改动文件。补丁回退未完成也需重新核验。模型决策视图在下一次变更前保留相应操作和失败回执，标出已确认的路径变化，移除过期的写后源码片段。原始记录保持完整。权限的风险等级不能证明文件有无变化。已确认的只读查询、未执行项和重放不会因此刷新验证。直接移动和删除文件都须单次审批。有工作区读取权限时，原生工具分批核对本轮写过的路径，只有与前序版本衔接的磁盘观测才更新检查目标。已消失文件按缺失复核，文件返回后按实际字节版本复核。恢复原内容或新建后消失的文件无净变化。其他偏离已写入版本的内容保持未核实。探测失败不视作删除，命令结果或磁盘观测本身都不能取得文件写入、交付或验收资格。原生路径检查从规范化的工作区根目录逐层解析现有路径，逐级核对符号链接。对已校验相对路径中不存在的后缀无需继续查询文件系统。
- 工具调用中的普通字符串保留原始空白、引号与换行。补丁语法错误单独报告，有效补丁仍须核对来源和版本。路径和类型转换仍按工具定义处理。参数溢出恢复只补充缺少的字段。
- 搜索成功、是否获得新的可用证据、是否允许修改工作区各有独立依据。文件搜索和只读命令交替使用时，连续发现候选项仍属同一次调查。新读取范围、实际变更与新的验证结论各自按证据判断进展。已成功但未推进验收的工具批次保留为观察反馈，不得报告执行错误或压低普通输出预算。相同路径回到本轮已见的文件版本时，换用其他编辑工具或回执文案不计为新进展。写入本身仍更新验证边界。模型能看到哪些写入回到了已有版本。同一编译环境再次返回相同文字时可告知模型，缺少完整诊断时不能据此推断所有错误都相同。同一变更版本下，相同检查在相同目录重复得到相同判定不会刷新停滞计时。新版本、不同检查或新判定仍可推进任务。审批用途仍随原参数保留。仅更改用途说明不会让同一工作目录的同一命令成为新的重试。结构化响应恢复仍有独立预算。
- 普通执行的请求提示、回复历史与最终判定共享同一份验收证据。模型修正临时断言并通过当前验证后，可以继续调用工具或直接报告结果。命令行参数被执行器拒绝时，可修正调用后重试。普通命令的管道退出码无法证明上游检查成功。真实失败的项目检查和未满足的契约仍需处理。允许报告部分结果时，提示不预设验证成功。自动编译回执记录为观察，编译结果仍由当前版本的专项检查判定。后续操作受阻时应说明实际缺口，已通过的检查依然有效，直到新的影响使其过期。编译通过本身不证明运行时行为保持不变。
- provider 没有产生合法工具调用时，下一次请求保留完整可见的 assistant 响应和结构化 runtime 反馈。在 `execute`／`validate` 尚有未清偿 effect debt 时，完整无工具答复形成 `non_actionable_response` 恢复事实，不能误记为 `empty_response`，也不能用说明文字把执行循环伪装成进展。该答复与准确反馈在同一 canonical transcript 中成对保留到实际出站视图，保持普通工具选择，不能仅因有正文无动作就强制 required、删成 evidence-only 或关闭读取面；真实空响应、协议诊断和已失败工具仍按各自事实恢复。源码读取提供修改依据，不建立用户必须修改的义务；真正 Execute 的完成仍由效果与验收证据决定。动作被精确拒绝时，必须用标准 `assistant.tool_calls -> tool(ACTION_NOT_EXECUTED)` 对关闭模型刚提交的原生工具状态，再附加恢复事实；同一 action identity 只保留一对，修改正文必须脱敏。只写一条 system 提示而省略工具结果会让部分本地模型从未观察到决策状态变化，并确定性重放同一动作。重试不能遗忘刚刚失败的尝试，也不能靠固定轮数收口。
- 失败检查只提示实际结果、测试假设与复验。连续失败次数不能说明实现有误。已有验证结论时，仍保留可用工具、实际协作状态与报告引用，移除编辑范围清单和派工建议。真实权限、源码版本和验收条件不随提示变化。
- 连续 provider 拒绝使用 ledger 派生的渐进恢复指引：核对失败事实、重构完成路径，并选择真正不同的动作或诚实报告缺口。精确动作去重、source lease、显式执行契约、权限与验证债务继续独立校验；恢复不撤下安全读取，也不强制单一编辑器或按模型名分支。source/parser 拒绝后的新补丁仍需当前源码凭据，失败补丁不会自动获得授权。纠错、读取或验证的重复次数只是软信号，不能单凭次数形成 partial/error 边界。未广告工具必须成为有 assistant/tool 因果对的无效果拒绝结果，不能作为无状态 transport failure 原样重试。最终 mutation 后缺少真实验收时不得 success；持续 10 分钟没有可执行进展才触发共享恢复停滞边界，普通 Execute 总耗时不参与该计时。
- 已拒绝的标准 assistant/tool 动作对保留到下一次 provider 的决策副本，以真实 `ACTION_NOT_EXECUTED` 工具结果关闭刚提交的动作；同一 identity 的旧拒绝对由最新回执合并，mutation 正文保持脱敏。不得再删除这对消息后另造一份 system 拒绝事实；真实源码读取回执仍按路径、版本和范围保留，canonical ledger 不变。
- provider 工具参数在生成 action identity 之前按工具 JSON schema 做递归标量规范化；例如数值字段的 `"260"` 与 `260` 必须是同一个动作。工具契约可以用只在 runtime 内可见、发送 provider 前会剥离的 identity-default 注解声明“显式默认值等价于省略”，不得针对模型名或事故参数编写临时修正规则。
- 原生工具仍由 provider 配置/能力决定。某一次请求使用文本信封 fallback 只挽救该请求，不能写成 Turn 级“已证明能力”并永久撤掉后续原生工具。
- 本地工具协议的默认值已经统一为 `auto`；LM Studio、Ollama、OMLX 不再因产品名默认进入 XML。真实 wire format 和兼容 fallback 由 adapter 能力与本次请求结果决定。
- 用户保存的 native/XML 是偏好，不是能力证明。Gemini adapter 当前尚未完成工具声明、`functionCall` 解析、调用历史回放和 `functionResponse` 结果回放，因此 Execute、child 和 Plan 即使偏好 native 也直接使用现有文本信封；四向测试全部通过前不得打开 native capability。
- 补丁按实际文件操作校验。新增不要求旧正文，纯移动需要完整原文和破坏性操作审批，审批中显示原路径和目标路径。新增或移动的目的地必须确认不存在。执行时仍以独占方式创建文件。
- workspace mutation 在落盘前复用共享 preflight：检查路径、当前源码、有限 diff 和拟写入源码。Rust 语言检查除 parser error 外还覆盖 JavaScript/TypeScript 模块重复导出这一类早期错误；真实 OMLX 回放适配器维持同一安全语义。
- mutation preflight 检查的是整份拟写入 post-image，不是补丁片段本身。原文件语法干净时，post-image 不得引入任何解析或模块早期错误；原文件已经损坏时，允许有界的分步修复，但拟写入诊断必须是既有完整诊断集合的严格子集：错误总数下降、报告未截断、且没有新增 error kind/symbol 或增加其重数。否则仍拒绝落盘。这样既不会要求弱模型一次原子清除多个独立旧错误，也不能用“错误数减少”掩盖新引入的破坏。
- 有限命令验收必须保留真实退出状态。文件描述符重定向（如 `2>&1`）不是后台进程，但包含 `| head` / `| tee` 等未保证 `pipefail` 的管道仍因退出状态含糊而拒绝；工作区根目录是默认 `cwd`，也接受 fail-fast 的安全目录前缀。分类器只承认具有可判定退出语义的测试、构建、lint、typecheck、check 与内联断言工具族；直接 CLI 调用与 package script 使用同一验收语义，不能把任意 shell 命令放宽为验证。
- Unity 系工程按工作区的 `ProjectVersion.txt` 选择对应引擎和版本。脚本写入提交后单独持久化编译回执，编译失败拦住 PlayMode 并保留结构化诊断。Shader 导入优先使用原生 Editor 通道，符合权限时也可由精确绑定的 MCP Editor 运行同一同步导入程序。通过回执需要匹配工程、Editor 版本、逐文件导入结果及本轮写入的文件版本。明确获批的 PlayMode 工程编辑器路径使用同一筛选和预期用例数，按精确工程选择已连接的编辑器或批处理。旧命令授权与额外文件操作需要经过范围修订。
- Unity Game View 工具从当前 Unity 项目的 Editor 取图。已提交的观察回执允许同一 Run 把内存中的原始帧送入模型请求；修改、后续 Editor 操作或重启后须重新截图。ChatArea 在所属 Turn 展示该帧，会话存储保留缩略图。截图记录的是画面观察，行为验收依然需要相应的测试或断言。
- Execute 与 Plan 根据已落盘的命令和回执推导自动生成的 `capsule_live`。实时展示和内部模型请求的隐藏时间线无需再各写一条事件。公开时间线、里程碑、监督决策和终态照常落盘。展示失败不能重试已经提交的命令。
- checkpoint v5 只持久化一份 canonical event ledger；动作/idempotency identity 使用固定长度摘要，避免把大参数反复写入 projection。Session、UI、调试器和 E2E 读取原始 checkpoint 时必须先调用统一 normalizer 重放 ledger，再访问 materialized aggregate；不得直接依赖可选 `.aggregate`，也不得为方便观察重新持久化第二份 aggregate/events。
- Execute 的 durable ledger 会派生 `source_only_frontier`。它只改变下一次请求的推进指引和稳定工具排序，不改变授权工具集合或 action identity；新增不同源码证据不能清除此压力，mutation receipt 才能清除。

尚未接线，不能写进完成声明：

- 没有通用 `MutationTransactionV1`、修改前镜像或 CAS 自动回滚器。当前只有修改前 scope/version preflight、修改 receipt 和后续验证；不能声称语法破坏会被自动恢复。
- mutation preflight 不是完整 typecheck 或跨文件引用分析。它能拒绝当前支持语言的解析错误和已实现的模块早期错误，但不能单凭这一关证明变量已定义、导入有效或项目可构建；这些仍需最终静态验证。
- 没有 Runtime 所有的长驻 dev-service 启动/readiness/清理生命周期。有限 validation 会拒绝 `npm run dev` 这类长驻命令；服务启动本身也不是验收。

## 8. Runtime 修改门

每次增加运行逻辑前按顺序完成：

1. 用调用点证明生产所有者；同时查看 v1 历史行为和当前 v2，写出两者失败的共同原因。
2. 写明原始用户目标、不可破坏的边界、准备删除的旧策略，以及为何现有共享能力不足。
3. 优先做减法：删除第二事实源、强制工具、固定轮次、重复上下文和 task-specific 分支。
4. 在拥有该边界的测试中先复现失败，只实现一个最小变化并立即运行聚焦测试。
5. 只有聚焦测试通过后才进入下一阶段；不要累计多层改动后一次性测试。
6. Runtime 单测通过不等于任务完成。对真实事故使用隔离 fixture、真实模型和匹配的行为 oracle。
7. 最终检查 Node、Rust、lint、build、相关 Playwright、UI 主题及原工作区哈希，再提交。

多轮真实 OMLX 回放必须隔离缓存变量：

1. 明确区分三层状态：`response-state` 是 Responses API `previous_response_id` 的 JSON 延续状态；十六进制分片中的 `.safetensors` 才是 SSD prefix/KV cache；hot/paged prefix 状态由已加载 scheduler 持有。每轮前分别记录适用路径、文件数/字节数、prefix hit rate、indexed blocks 和当前 loaded model。
2. 任何 cache clear、文件删除或 unload 前必须确认 `active_requests=0`、`waiting_requests=0`。需要完全冷启动对照时，先通过支持的模型管理接口卸载并确认目标模型既未 loaded 也未 loading，再用已认证的 OMLX admin control 依次清 hot 与 SSD prefix tier。
3. 管理接口不可用且用户明确授权删除缓存时，本地兜底也只能在 idle + unloaded 后删除**已解析并逐个核对的十六进制 shard 目录直属 `.safetensors` 文件**。禁止删除 `.omlx`/cache 根目录、模型权重、response-state、vision features、活动 boundary snapshots 或任何未解析变量/通配目标。
4. 清理后验证 SSD shard 文件数为 0，再只加载目标模型并确认状态稳定。若本来就是 0，记录“SSD prefix cache already empty”，不要假称执行了有效清理。仅清 `response-state` 不能隔离 prefix 命中；仅删 SSD 文件也不能证明已加载 scheduler 的内存状态已清空。

真实回放适配层必须保留生产工具的安全语义。特别是 `read_file_window` 的
`contentVersion` 不得在 IPC/mock/fixture 转换时丢失；否则回放制造的是一个
生产中不存在的“永远没有版本化读取授权”的假故障。遇到这种失败应修复适配层，
不得放松生产 mutation preflight。语法检查 mock 同样必须覆盖生产已承诺的
模块早期错误；不能用只做 parse 的弱替身让回放写入生产会拒绝的代码。checkpoint
观察器同样必须 normalize/replay canonical ledger，不能因为持久化形态没有
materialized aggregate 就误判 Runtime 未启动或没有终态。

禁止以如下方式“让测试变绿”：

- 针对中文请求、MD Viewer、某个模型名或某条错误字符串添加业务分支；
- 用动作/轮次数耗尽直接生成终态；
- 强制模型下一步只能调用一个工具；
- 把任意 mutation + 任意 passed command 当 success；
- 提高存储上限、context 上限或超时来掩盖递归、重复或协议问题；
- 修改期望值去固化一次事故中的错误策略。
