# 多会话协作与调试日志

## 先试一批任务

在项目工作区输入 `/协作 修复背包和音量保存问题，分别验证`。也可在执行中选择 `/协作`，或在未完成的任务清单下选择「用 /协作 继续这份清单」。

`/计划` 和 `/协作` 互斥。选择后一种模式会替换前一种，同时输入两条指令会保留草稿并提示选择。需要先审阅时，先用 `/计划`，在审阅窗口勾选「批准后开启多会话协作」。只有批准成功、进入执行阶段后，主会话才能分派修改。

- 当前主会话负责协调，检查和简单任务留在这里。模型按实际需要从清单或已批准的计划里选择独立修改。没有可分派的任务时不会为了凑数创建会话。
- 协调人看到的可分派文件与实际分派使用[同一套范围判断](../src/lib/sessionCollaboration.ts)。进行中的修改仍可分派。已有写入回执或由其他成员占用的文件会被排除。没有明确目标时提示补充文件，部分文件被占用时需明确指定可分派的部分。
- 同时派发的任务都涉及同一文件时，主会话保留该文件，成员处理其余部分。成员只能查看项目源码、汇报和提交草稿。写入、命令和 Unity 编辑器操作由主会话按原权限执行。
- 成员只给出文字答复就结束时，修改任务仍显示「受阻」。主会话能从等待或查询结果中读到成员说明，并接回任务继续处理。交接说明最多保留 2000 个字符，完整答复可在二级会话中查看。
- 工作区最多同时有 6 个忙碌的受管会话，包括其他已有任务。可用模型并发数较低时会排队。「待分派」表示还没有名额，「等待模型」表示已经创建成员，正在等模型资源。
- 电脑和手机都能在工作区侧栏展开主会话。单击二级会话先预览，再选择「进入会话」查看只读记录。要改变要求，请告诉主会话。最近一批排在前面，之前的分工在「更早的协作」里。
- 本批暂停新增子智能体，结束后恢复原偏好。协调人通过 `coordinate_sessions` 分派，成员通过 `prepare_session_change` 交稿。中途切换时保留已经发出的历史，最新指引说明当前的分派方式。点击主会话停止按钮会停止整批。已写入的项目文件保留，未核对的草稿可以在继续时检查。若仍有成员未确认停止，可点「重新确认停止」。
- 常规会话重启后先恢复进度，点「继续剩余任务」才会继续。临时会话的草稿仅在内存里，退出前请留意提示。确认整组删除会删除关联会话和历史批次，放弃草稿需要单独勾选，已写入项目的文件保留。

## 从电脑上的日志定位问题

打开「设置 → 调试日志」，导出后搜索 `session.collaboration`。先用 `batchId` 找到一批，再用 `taskId`、`member` 和 `attempt` 区分同一任务的不同成员和接替次数。

`enabled` 只表示协作已开启。即使清单包含可分派的文件，协调人也可以自行完成。若日志包含模型请求，可核对最新的 `[session_collaboration]` 和 `assignable_targets`，再查看是否调用了 `coordinate_sessions(action=assign)`。收到成员草稿后，主会话可复用仍在请求中且版本匹配的计划读取回执。

| 想确认的事 | 查看哪些事件 |
| --- | --- |
| 是否开启，为什么没有分派 | `enabled`、`assignment_plan`、`assignment_rejected`。查看任务数和共享文件数 |
| 是否在排队 | `queued`、`member_started`、`model_wait`、`model_started`、`model_finished`。模型首次响应和结束的区间可用来判断是否重叠 |
| 成员有没有收到指示 | `member_report`、`guidance_sent`、`guidance_received`、`guidance_rejected`、`member_ignored` |
| 草稿是否真的写入 | `draft_prepared` 代表交稿，`draft_selected` 代表选中，`write_confirmed` 才表示拿到文件修改回执。遇到 `draft_rejected` 或 `write_blocked` 看 `reason` |
| 停止、继续、删除 | `stop_requested`、`stop_unconfirmed`、`stop_completed`、`restore`、`resume_accepted`、`closed`、`deletion_review`、`deleted`。查看 `drafts` 和 `uncertain` |

协作事件记录标识、计数、耗时和状态码，不写入草稿正文、完整命令或项目路径。分享完整调试日志前仍要检查其他来源的敏感信息。

## 代码和验证

- [分工规则](../src/lib/sessionCollaboration.ts)、[派发与等待](../src/store/runtimeV2/sessionCoordinator.ts)、[成员草稿](../src/store/runtimeV2/sessionWork.ts)、[停止](../src/store/sessionCollaborationStop.ts)、[恢复](../src/store/sessionCollaborationRecovery.ts)、[删除](../src/store/sessionCollaborationDeletion.ts)。
- [手机显示与权限](../src/store/remoteSessionCollaboration.ts)、[手机交互](../remote-web/src/SessionCollaboration.tsx)。电脑和手机网页需要配套版本。已有云端网页需正常更新后才会出现新入口。
- [规则测试](../tests/node/session-collaboration.test.mjs)和[模拟工作流](../tests/e2e/sessionCollaborationFlow.ts)使用隔离数据。真实模型、真实手机连接和 Unity 工程需要另行验证。
