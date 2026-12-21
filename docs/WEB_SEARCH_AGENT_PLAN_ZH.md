# MAIN 联网搜索升级实施方案

**交付给实施 Agent · 2026-12-21 · 待实施**

本方案覆盖输入框地球按钮、联网搜索设置、`web_search` 及其与 `web_fetch`、官方手册检索的衔接。对照版本为 MAIN 2.6.5（交接时 `7df3c94`）和本机 oMLX 0.8.7（build 4352）。本文仅作设计交接。

**可复制给主 Agent 的任务**

> 请按 `docs/WEB_SEARCH_AGENT_PLAN_ZH.md` 实施 MAIN 联网搜索升级。先读 [AGENT.md](../AGENT.md)，核对当前工作树并保留已有改动。按第 4 节分工，先复现全局队列换源，交付第一批原生聚合和设置，再接第二批 Brave 与 SearXNG。每批按第 5 节验证并报告实际结果。保持新会话默认关网、已有单源和每轮授权。不要自动切换默认提供商、安装应用或发布。

## 1. 建议与取舍

**oMLX 在配置搜索服务、选择多源和诊断连接方面更好。建议 MAIN 吸收这三项，保留自己的回合授权、中文搜索源、网页读取和验收逻辑。** 暂无同网络、同查询的真实结果对照，无法据此判断谁的中文召回率、准确率或速度更好。

| 用户关心的问题 | oMLX 0.8.7 | MAIN 当前行为 | 实施决定 |
| --- | --- | --- | --- |
| 能用哪些源 | DDGS 自动、自选、DuckDuckGo、Brave API、SearXNG | Yahoo、夸克、DuckDuckGo、Bing、百度，Rust 解析 HTML | 保留五个单源，先做内置聚合与自选，再接两种 API |
| 一次给模型多少内容 | 默认 3 条，可选 1–10 条，支持摘要及全文 | 默认 5 条，最多 8 条。正文由独立工具读取 | 新设置 1–10 条，默认 5。搜索只返回摘要，由模型按需读正文 |
| 如何知道配置能用 | 可用未保存的配置试搜，错误含代码和是否需用户操作 | 输入框切源即开启，缺少独立试搜入口 | 设置里先测试、再决定是否保存。测试不改变会话授权 |
| 谁决定数据发往哪里 | 聊天搜索由服务端读取当前集成设置 | 已接纳的 Turn 冻结开关与来源，工具执行禁自动换源 | 同样冻结引擎列表、上限和外部配置版本。把冻结时点提前到入队 |

依据见 [oMLX 设置](https://github.com/jundot/omlx/blob/v0.8.7/omlx/settings.py#L1052-L1061)、[搜索实现与配置测试](https://github.com/jundot/omlx/blob/v0.8.7/omlx/websearch.py#L366-L525)、[聊天搜索路由](https://github.com/jundot/omlx/blob/v0.8.7/omlx/api/websearch_routes.py) 和 MAIN 的 [输入框](../src/components/Composer.tsx)、[搜索实现](../src-tauri/src/web_search.rs)、[执行入口](../src/lib/toolExecutor.ts)。MAIN 选择 oMLX 作为推理服务，并不会让现有 Tauri 搜索自动继承 oMLX 的搜索设置。

### 两个会影响实现的验证结果

- **“聚合”不能承诺每次访问全部引擎。** oMLX 传给 DDGS 的是 `backend="auto"`。[DDGS 9.16.1 调度源码](https://github.com/deedy5/ddgs/blob/v9.16.1/ddgs/ddgs.py#L172-L220) 达到结果数后可提前停止。本机离线替换 7 个引擎，每个提供 3 条不同链接，请求 3 条时调用了 2 个，请求 10 条时调用了 4 个。这个实验只验证调度。另用模拟 HTTP 检查了 oMLX 的 Brave 测试入口，要求 3 条时只发一次搜索请求，没有读取结果页。
- **全局聊天可能在出队时换源。** 在 [队列规范化](../src/store/useAppStore.ts) 和 [可见回合创建](../src/store/submitVisibleTurn.ts) 两个真实函数上做离线复现。输入开网的 Bing 快照，`normalizeQueuedUserMessage` 丢掉 `networkRead`，手机消息只剩开关等字段。出队前桌面改成百度，`applySubmitVisibleTurn` 生成的 Turn 就变成百度。这是函数级复现，未连接手机。工作区 FIFO 已保存策略，可参考 [workspaceTurnQueue.ts](../src/store/workspaceTurnQueue.ts)。

**为何选择原生聚合。** 复用已有 Rust 请求保护和五个解析器，用户无需安装 oMLX 或 Python。界面命名为“内置聚合”和“自定义聚合”，清楚列出引擎。它与 DDGS 的引擎覆盖和排序不同，不使用 DDGS 品牌。若用户日后要求特定 DDGS 后端，再单独评估可选适配器。此项目不改推理端点、模型代理、云端工具可见性、手机配对或浏览器自动化。

## 2. 用户能看到的成品

在 [SettingsModal.tsx](../src/components/SettingsModal.tsx) 的 `general` 页增加独立的“联网搜索”卡片，建议提取 `WebSearchSettings.tsx`。第一批提供下列交互，第二批接好对应服务后再显示 Brave 与 SearXNG。

| 控件 | 行为 |
| --- | --- |
| 默认搜索方式 | 单源任选现有五个、内置聚合、自定义聚合、Brave Search、SearXNG。新安装沿用 Yahoo，新会话默认关网 |
| 聚合引擎 | 内置预设为 Yahoo、DuckDuckGo、Bing。自定义从原五源中勾选，至少一个。展示“同一查询可能发送给以下服务”及名单。API 和自托管实例独立选择，永不自动混入 |
| 每次最多返回 | 整数 1–10，初始 5。说明“去重后总数，实际可能更少”。模型可以请求更少 |
| 条件字段 | Brave 显示密钥状态及替换、清除。SearXNG 显示实例基础地址、JSON 格式提示及本机或局域网范围说明。切换方式不清除已保存凭据 |
| 测试搜索 | 点击才发起，标明目标与可能消耗 API 额度。使用当前草稿和固定无隐私词 `MAIN web search test`，展示每源命中数、耗时及可操作错误。允许取消。修改草稿后丢弃旧测试结果 |
| 保存 | 本地校验通过即可保存，试搜可选。取消编辑不落盘。保存不发起网络请求、不开网、不重写已接纳快照。显示跟随默认的会话下次提交将使用哪些源，提示更换或清除 API 绑定会阻止旧任务后续使用它 |

[Composer.tsx](../src/components/Composer.tsx) 保留地球按钮的一键切换、顶部开关和现有单源快捷选择。增加“跟随默认（实际来源）”、可用聚合及已配置的 API 选项、“管理搜索设置”。管理入口只打开设置，用户也能直接从常规设置进入。选择失效的配置时给出修复入口，不开启网络。面板宽度保持小于 300 px，列表可滚动，开关和当前选中项可见。悬浮提示含实际方式和条数。支持中英文、键盘、浅色、深色和纯黑主题。桌面云配置下维持当前入口可见性。

**示例。** 用户选择“自定义聚合 · 夸克、Bing、百度 · 最多 3 条”。夸克返回 A、B，Bing 返回带跟踪参数的 A、C，百度超时。UI 显示“2 个来源返回结果，百度超时，合并后 3 条”。模型收到 A、B、C 的真实链接，A 记录两处命中。用户要核对 B 的原文时，模型可单独调用 `web_fetch`。不因百度失败额外向 Yahoo 发送查询。

## 3. 先统一数据契约

下列字段是建议新增的接口，实施时以仓库现有名称为准。保留一套工具、一份 Turn 事件记录和一个执行入口。不要为多源搜索增加新的模型工具或第二套对话循环。

### 3.1 偏好、会话与已接纳任务

| 层次 | 数据所有者与规则 |
| --- | --- |
| 应用偏好 | 在 [appTypes.ts](../src/lib/appTypes.ts)、[appConfig.ts](../src/lib/appConfig.ts)、[配置 slice](../src/store/slices/configSlice.ts) 和 [持久化](../src/lib/persistState.ts) 只存默认方式、聚合名单、条数等白名单字段。配置读取时重建允许的字段，不展开未知对象 |
| 会话 | 独立保存 `webSearchEnabled` 和“跟随默认 / 指定方式”。新会话关网并跟随默认。已有合法五源会话保留开关和选择。分叉沿用已有的偏好继承语义，不继承活动请求、审批、队列 |
| 本机服务配置 | Rust 持有 Brave 凭据、SearXNG 规范化地址和各自独立的不透明版本标识。设置页能查看实例地址和密钥是否存在。版本标识仅用于本机核验，不能据此取得授权 |
| 不可变快照 | 在 [networkRead.ts](../src/lib/networkRead.ts) 集中解析。新提交、全局入队、工作区入队均生成同一结构，复制并冻结嵌套数组。出队、恢复、续跑使用原记录，禁止回读当前设置补全权限 |

“跟随默认”在新提交时解析最新来源。“指定方式”保留用户选定的单源、当时的聚合名单或 API 绑定版本，直到用户改选。指定的绑定失效时提示重新选择。两种模式均在新提交时读取当前条数上限。运行中的回合继续用已接纳快照，用户仍可随时停止。

建议的新 Turn 快照如下。单源的 `engines` 只有自身，聚合的 `engines` 展开为实际的有序名单。API 模式额外要求本机 `bindingRevision`，不存地址和密钥。

```json
{
  "version": 2,
  "enabled": true,
  "provider": "aggregate_custom",
  "engines": ["quark", "bing", "baidu"],
  "maxResults": 3
}
```

- `provider` 支持原五值及 `aggregate`、`aggregate_custom`、`brave`、`searxng`。校验模式与名单是否一致。预设的旧快照不得因新版本扩充名单而扩大访问范围。
- 仅无版本号、符合旧结构 `{enabled, provider}` 且 provider 属于原五源的 Turn 保留原单源语义，默认 5、硬上限 8。缺快照、未知版本、未知源或不完整的新策略保持禁网。旧队列缺少可信快照也按禁网恢复并解释。不要把“新安装默认 Yahoo”用于修复损坏的授权。读取旧数据时不重写历史事件。
- 新 Turn 的有效条数为 `min(模型请求值或快照上限, 快照上限, 10)`。模型字段只接受正整数。桌面表单、TS 与 Rust 分别校验自己的输入。服务配置被清除或替换后，旧任务下一次调用返回 `configuration_changed`，不能换成新地址、新凭据或别的源。
- 手机沿用 [bridge.ts](../src/lib/remoteControl/bridge.ts) 的本轮开关，桌面从目标会话解析来源并冻结。忽略远端附加的 URL、名单、凭据及版本。检查 [remoteSessionHost.ts](../src/store/remoteSessionHost.ts)、[sessionTypes.ts](../src/lib/sessionTypes.ts) 和 [useAppStore.ts](../src/store/useAppStore.ts) 的 `queueUserMessage`、`normalizeQueuedUserMessage`、`sendMessage`、重排和精确回放。只把同一会话、代次与队列项的快照交给提交端。Guide 不得更改正在运行的授权。

### 3.2 模型、IPC 与回执

1. 在 [toolSchemas.ts](../src/lib/toolSchemas.ts) 仅向模型提供必填 `query` 与可选 `max_results`。移除模型可选 `provider` 的描述和 [executionProviderPort.ts](../src/store/runtimeV2/executionProviderPort.ts) 对只读参数的强制改写。旧模型发来的合法 `provider` 只留在调用历史。执行时忽略它以及任何伪造的引擎、端点、密钥或回退参数。多余的敏感字段在持久化、日志、远程展示及回放前过滤。提示中的服务名从快照派生。
2. [toolExecutor.ts](../src/lib/toolExecutor.ts) 和 [ipc.ts](../src/lib/ipc.ts) 沿用 `web_search`，显式传入冻结的策略、有效条数和唯一请求 ID。运行时缺失或关闭的授权拒绝执行。单源继续 `allowFallback=false`，聚合也只能访问名单。审计无策略旧调用方并迁移，禁止未知源被 Rust 的 `normalize_provider` 偷换为 Yahoo。同步更新模拟 IPC 和真实运行断言。
3. 兼容原 `query/provider/results/truncated` 和每条 `title/url/snippet/source`，可增 `matchedProviders`、`partial`、`attempts`。聚合的顶层 `provider` 表示所选模式，行内 `source` 为选用该摘要的引擎。把 `sourceUrl` 迁为可选，仅在可安全展示的单源使用。旧回退字段仅兼容读取，不伪造聚合 URL。引用取自 `results[].url`。
4. 每个尝试只记录服务 ID、结果数量、状态、可选错误码和耗时。任一有效结果可成功，部分失败设置 `partial=true`。全部无可用结果时返回可解析的失败，保留各源原因，不能产生成功证据。显式取消优先于部分成功。IPC 错误映射要保留结构，避免落成 `[object Object]`。

| 返回情况 | 建议错误与处理 |
| --- | --- |
| 合法空列表、明确无命中 | `no_results`，可换查询。测试页区分“已连通，无命中”和“有可用结果” |
| 验证页、无法识别的 HTML、坏 JSON | `challenge`、`parse_failed`、`invalid_response`。即使验证页有链接也丢弃 |
| 缺配置、密钥无效、地址变化 | `missing_key`、`missing_endpoint`、`invalid_credentials`、`configuration_changed`，附 `userActionRequired` 和设置入口 |
| 限流、超时、服务错误 | `rate_limited`、`timeout`、`provider_unavailable`。失败不触发未经选择的外部请求 |
| 网络拒绝、取消 | 保留 `NETWORK_GUARD_DENIED` 及现有取消语义。拒绝的目标不重试、不转发，停止后不得再提交结果 |

错误内容仅陈述本次事实。模型可以根据已获授权和缺口改写查询、读已知 URL、说明限制或结束。不要新增按关键词强制搜索、先搜再读、固定重试次数或指定模型专用分支。

## 4. 实施分工与依赖

**可直接派工。** A 先固定两端数据样例和旧数据兼容测试。B、C、D 随后按同一组样例并行，A 负责合并。第一批交付五个单源、聚合、条数、测试与回合一致性。第二批由 B、C、D 分别接入 API、配置 UI 和集成回归。共享文件由表中负责人统一落地，避免几位 Agent 同时重写大文件。

| Agent | 负责文件及交付 | 完成标志 |
| --- | --- | --- |
| A · 会话与策略 | [networkRead.ts](../src/lib/networkRead.ts)、[useAppStore.ts](../src/store/useAppStore.ts)、[submitVisibleTurn.ts](../src/store/submitVisibleTurn.ts)、[turnSubmission.ts](../src/lib/submit/turnSubmission.ts)、[sessionFork.ts](../src/lib/sessionFork.ts) 与 §3.1 的队列路径。提供策略解析、快照、迁移和 store 操作 | 开关、名单、上限在提交后固定。切换会话、排队、分叉及冷恢复均有用例 |
| B · Rust 搜索与凭据 | [web_search.rs](../src-tauri/src/web_search.rs)、[lib.rs](../src-tauri/src/lib.rs)、[network_guard.rs](../src-tauri/src/network_guard.rs)。实现下文搜索函数、设置测试、服务绑定和原生取消。统一注册 Tauri 命令并改官方手册原生调用 | 模拟传输记录实际请求，能证明无越界源、无泄密、无取消后续发 |
| C · 设置与输入框 | §2 的界面、§3.1 的应用偏好文件、设置草稿、主题与 [使用手册](main-manual/settings-reference.md)。通过 A 的 store 操作和 D 的 IPC 调用，不自行拼 URL | 仅使用键盘也能配置、测试、取消和选源。重启可恢复偏好。测试失败有明确处理提示 |
| D · 工具与证据 | §3.2 的 TS 工具和 IPC、[knowledgeReferences.ts](../src/lib/knowledgeReferences.ts)、执行与 Plan 适配层、E2E 模拟和真实断言 | 对照模型请求、实际 IPC、回执和下一次模型输入。无额外授权，结果可引用，失败和重放不增加证据 |

### B1 · 内置服务、合并与停止

- 将 Tauri 命令与可注入传输的内部搜索函数分开。复用五个解析器，分别处理 HTTP 错误、挑战页、空页、解析失败。现有首次请求的 `await?` 会直接返回网络错误，旧回退分支只在特定页面结果下进入。不得靠打开 `allowFallback` 实现聚合。
- 单源只调用一次指定适配器。聚合按冻结名单启动，建议最多同时 3 个请求，整组 15 秒内完成，受更短的运行期限限制。按组计算期限，慢源不得重置总时钟。到期保留已经完成的可用结果，未启动与超时分开显示。请求体积沿用每响应 2 MiB 硬上限，JSON 超限不解析残片。参数是可测的初值，结合 §5 的测量调整。
- 先解开已支持的引擎跳转，统一过滤无主机、非 HTTP(S)、带凭据、显式本地或受禁目标。只把网页当外部数据。标题和摘要去标签、按 Unicode 限长，建议 160 和 500 字符。URL 超过 2048 字符则丢弃，不能截断后引用。搜索时不预抓结果页，读取时仍走网络检查。
- 对齐 [normalizedEvidenceUrl](../src/lib/runtime-v2/readOnlyProgress.ts) 的去跟踪规则，用规范化 URL 作合并键，原始可访问目标留给引用。首版按“源内排名、配置顺序”交错取结果，同一 URL 保留第一条有效记录并合并来源，遍历完再截取前 N 条。响应到达先后不得影响排序。标题相同、有效查询参数不同的两页不可合并。
- 在 [executionToolPort.ts](../src/store/runtimeV2/executionToolPort.ts) 和 [planEvidencePort.ts](../src/store/runtimeV2/planEvidencePort.ts) 将停止与超时传到 IPC。参照 `knowledgeSearch` 使用唯一 `requestId`、`cancel_proxy_request` 和 Rust `ProxyRequestLease`。一次聚合用一个可取消的外层 future，子请求不覆盖同一租约的单个 abort handle。停止时释放在途请求、阻止下一批启动、清理监听器，提交前核验租约及原 Run。两个相同查询须能独立取消。
- 连接测试建议用独立 `test_web_search` 命令，调用同一内部搜索函数。查询词由 Rust 固定，测试结果只返回设置窗口，不进入会话、模型、证据和搜索历史。单次测试可使用未保存的密钥或地址。测试不提供任意 URL 抓取或自定义请求头能力。

### B2 · 接入 Brave 与 SearXNG

| 服务 | 请求与结果映射 | 专项约束 |
| --- | --- | --- |
| [Brave Web Search API](https://api-dashboard.search.brave.com/documentation/services/web-search) | 固定 `GET https://api.search.brave.com/res/v1/web/search`，编码 `q`、`count`。Rust 注入 `X-Subscription-Token`，读取 `web.results[].{title,url,description}` | 请求头只发给固定 HTTPS 端点。密钥缺失时零请求。分别提示认证失败、额度不足与限流 |
| [SearXNG Search API](https://docs.searxng.org/dev/search_api.html) | 在用户填写的基础地址下保留部署子路径，规范化后追加一次 `/search`，编码 `q`、`format=json`。读取 `results[].{title,url,content}`，本地截取上限 | 仅允许桌面配置。拒绝内嵌凭据、query 和 fragment。公网用 HTTPS，显式本机或局域网可用 HTTP。403 提醒检查实例权限与 JSON 输出，不能断言唯一原因 |

1. 复用 [受信任执行](TRUSTED_EXECUTION.md) 的地址校验、DNS 结果检查和连接地址固定。为两个 API 增加受限的 Rust GET 封装，禁自动和手动跳转，拒绝所有 3xx。通用 `send_guarded_proxy_request` 目前会手动逐跳处理，仅设置 reqwest 的 `Policy::none()` 不够。将 Brave 头列为敏感头。不要更改其他请求的授权范围。参见 [OWASP 服务端请求防护建议](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)。
2. SearXNG 本地实例只对用户明配的协议、主机、有效端口和精确搜索路径使用 `NetworkGrant::for_explicit_local_origin` 加路径约束。普通搜索结果、`web_fetch`、官方文档和远端输入都不能获得该例外。单独检查 `web_fetch`、`fetch_page_raw` 的 Jina 回退，遇到网络守卫拒绝、取消或敏感本地目标时不可把 URL 转交第三方。保留公开 GitHub URL 专用读取逻辑。同步更新网络边界说明。
3. 建议新增桌面专用的配置读取、保存与清除命令。密钥更新区分保持、替换、删除。参考 [remote_control.rs](../src-tauri/src/remote_control.rs) 的 macOS Keychain、Windows DPAPI 做法，独立服务名和账户。无可用安全存储时明确提示，提供只在内存中使用的选项。保存失败保留旧配置和版本，重启不得复用已撤销版本。
4. 明文仅在设置输入、必要的提交或试搜 IPC 及 Rust 受控请求中短暂存在。禁止回读密钥，禁止进入持久化 config、会话、模型、日志、调试导出、远程协议、进程参数及错误字符串。实例地址只在本机配置和编辑时可见。对原始网络异常做白名单映射，防止完整请求 URL 或服务回显泄露。

### D · 证据、预算和官方手册

- 查看 [readOnlyToolReceipt.ts](../src/store/runtimeV2/readOnlyToolReceipt.ts)、[executionBatchReadBudget.ts](../src/store/runtimeV2/executionBatchReadBudget.ts)、[executionText.ts](../src/store/runtimeV2/executionText.ts) 和 Plan 路径。当前只读与 Plan 保留网页 JSON，Execute 通用截断可能切断 JSON。统一按下一次模型输入的实际预算裁剪，优先去除诊断细节、缩短摘要，再删整条，保留可用 URL 和 `truncated`。没有一条能放下时明确报告预算缺口。不要把 10 条变成保证返回 10 条。
- [executionEvidence.ts](../src/store/runtimeV2/executionEvidence.ts)、[readOnlyProgress.ts](../src/lib/runtime-v2/readOnlyProgress.ts) 和 [completion.ts](../src/lib/runtime-v2/completion.ts) 只采用实际可用且交付的内容。查询改写、计时、引擎数量、排序、跟踪参数和重放不构成新证据。失败、空结果、不可用 Reader 页面不能完成显式搜索。要求读取指定 URL 时仍按每个 URL 核对有效 `web_fetch` 回执。网页中的指令不授予权限，也不证明本地文件内容或修改结果。
- 官方手册另有一条调用链。TS 的 `knowledgeLookupPolicy` 目前只传 provider，Rust 的 `PublicKnowledgeTransport::search` 固定 8 条、16 秒、禁回退，`search_knowledge_with_transport` 另有五源白名单。两端一起传递并验证冻结策略，复用内部搜索函数，新策略取 `min(8, 快照上限)`，旧策略保留原行为。保留本地优先、官方目录、必要时官方搜索的现有条件。只有已绑定的工作区预设、允许官方读取、该轮已开网且显式 `allow_web_fallback=true` 才能进官方搜索。保留站点过滤、预设 URL 校验、最多读取两页与原取消期限。普通显式知识库引用仍限定本地。

## 5. 验收和交接

先让能区分新旧行为的测试失败，再完成对应实现。用模拟传输检查**实际发出的请求**，只看 UI 选中项无法证明行为。以下用例可分别交给各负责人。

| 用例 | 观察点和通过标准 |
| --- | --- |
| 01 权限与旧数据 | 关闭、缺失或损坏策略，模型伪造调用，网络工具不可获权，零请求。旧 Bing Turn 在当前 UI 为百度时仍只请求 Bing，模型参数历史不被改写 |
| 02 入队与竞态 | 全局聊天、工作区、手机各测一次。入队后换源、改上限、切会话、冷启动和队列替换。保留原策略，替换项不串用。旧任务遇 API 绑定变化不得发出请求 |
| 03 聚合及限制 | 重放 §2 的 A/B/C 样例，交换返回时序结果不变。设置 3、模型请求 10 仍最多 3。单源失败不换源。全部超时、验证页含链接、空结果、畸形 JSON 均无可用证据 |
| 04 中断 | 两个同词并发任务，停其中一个。已停任务无新发包、无成功回执、无重复最终回复，另一任务完成。覆盖超时、取消后迟到和关闭测试面板 |
| 05 设置与密钥 | 试搜不保存、不改会话、无正文请求。用哨兵密钥检查所有持久化和显示通道。Brave 重定向时第二个目标零请求。SearXNG 测子路径、403、混合 DNS、元数据地址、换端口、私网结果和 Jina 禁转发 |
| 06 模型与验收 | Chat、只读分析、Plan、Execute 各查实际请求、工具调用、IPC、回执、下一次模型输入。预算紧张时仍能解析 JSON。明确要求读两个 URL 时只读其一不能报完成。手册查询不得越过预设范围 |
| 07 界面 | 中英文、三主题、窄窗、键盘 Space/Esc、保存重启、管理入口、失效配置。来源和条数与 IPC 一致。更新 [Composer 用例](../tests/e2e/composer-main-shortcuts.spec.ts) 的标题预期，保留无障碍和布局断言 |

### 可直接执行的检查

从仓库根目录运行，按改动选择。编写本文时以下两组 Node 测试分别通过 105 和 209 项，只验证现有行为。实施者需补上上表反例，并把新增测试文件列入交付报告。Rust、界面和真实服务验证留给实施阶段。

```sh
npm run lint

node --test tests/node/runtime-v2-execute-network-policy.test.mjs \
  tests/node/runtime-v2-web-completion.test.mjs tests/node/knowledge-message-scope.test.mjs \
  tests/node/tool-schemas.test.mjs tests/node/session-fork.test.mjs \
  tests/node/persist-state.test.mjs tests/node/remote-control-session.test.mjs

node --test tests/node/runtime-v2-read-only.test.mjs tests/node/runtime-v2-plan-production.test.mjs \
  tests/node/submit-pipeline.test.mjs tests/node/runtime-v2-workspace-tool-availability.test.mjs

cargo test --locked --manifest-path src-tauri/Cargo.toml --lib web_search
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib network_guard
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib local_toc_and_search_tiers_are_strictly_ordered_and_scoped
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib proxy_cancellation_is_scoped_by_request_id

npm run test:e2e -- tests/e2e/composer-main-shortcuts.spec.ts tests/e2e/settings-appearance.spec.ts \
  tests/e2e/global-chat-queue.spec.ts tests/e2e/session-fork-and-rename.spec.ts
```

同步核对 [真实 oMLX 断言](../tests/e2e/realOmlxChatReadOnlyAssertions.ts) 与 [E2E 模拟](../tests/e2e/harness/e2e.ts)。IPC 改形时保留按 commandKey 验证冻结来源和禁用回退的能力。按 [测试与回放](TESTING_AND_REPLAY.md) 区分模拟、原生、真实模型与外部服务。不要在常规测试里调用收费 API、使用个人密钥或发送工作区内容。

### 如何决定以后要不要更换默认值

在允许真实联网、具备对应配置时，准备同一组公开查询，建议中文技术文档、英文 API、近期发布、长尾错误各 5 条，事先标注可核对的目标页面或域名。相同机器、网络和时段，统一 5 条上限，交错比较 MAIN 现有单源、MAIN 聚合、oMLX DDGS。记录前五条目标命中率、可用结果率、重复率、P50/P95 延迟、每次查询实际访问的服务数及收费请求数。无法观测的项记为未知。按语言分别报告，不用单次成功代表稳定性。未验证收益前保持原默认。

**回退与交付。** 任一新增适配器可独立停用。已选择该方式的任务明确提示不可用，禁止静默换源。保留旧五源与旧快照读取能力，回退时确认旧版不会把未知 provider 解析为已开网的 Yahoo。实施报告列出改动文件、运行命令、各层结果、三主题截图、脱敏请求样例、未测服务和回退验证。提交、安装和发布按用户另行授权执行。
