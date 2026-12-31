# MAIN 受信任执行边界

跨层排查先区分三件事。

| 问题 | 责任位置 |
| --- | --- |
| 此回合是否允许执行 | TypeScript 的 [调用授权](../src/store/runtime/executionAuthorization.ts) 结合当前任务、可用能力、用户限制及具体审批判断 |
| 这个操作实际能否安全执行 | [Rust 受信任执行](../src-tauri/src/trusted_execution.rs)、[网络检查](../src-tauri/src/network_guard.rs)、[命令权限](../src-tauri/src/harness/permissions.rs) 和 [原生入口](../src-tauri/src/lib.rs) 核对具体参数及运行环境 |
| 结果是否满足任务 | [验证契约](../src/lib/validationContract.ts) 和 [运行时验收](../src/lib/runtime/terminalFacts.ts) 按真实结果、目标和版本核对 |

修复误拒绝时先定位返回原因的那一层。已有权限覆盖某项动作时，避免在其他层重复询问。用户明确要求逐次审批的操作仍单独确认。桌面控制和破坏性操作需要逐次审批。依据[调用风险](../src/lib/toolCapabilities.ts)判断实际操作，补丁中删除文件或移动源文件也适用。单次批准只对相应调用有效，不能跳过原生检查。执行许可也不能证明验证通过。

这里的约束覆盖已接入受信任执行模块的 MAIN 操作。外部程序仍可能自行解释参数、配置和内部 I/O。不要据此声称提供了 OS 级文件沙箱或全进程网络隔离。

## Workspace 路径

默认权限和自动审查下，Rust 先确定工作区根目录的规范路径，再解析请求目标。以下规则适用于普通工作区路径。[Skill 外部只读目录](#skill-外部只读目录)另由原生入口核验。

- 现有路径必须 canonicalize 后仍位于工作区根目录。
- 允许新建的路径会先寻找最近的现有父目录，canonicalize 父目录后再拼回缺失部分。
- 工作区外的绝对路径、`..`、平台前缀和经 symlink 逃逸的路径被拒绝。resolver 只在绝对路径明确位于原始或 canonical workspace root 下时把它转换为工作区相对路径。
- 真实 mutation 前必须重新校验路径身份，不跨越无关 await 长期持有旧解析结果。

生产文件入口通过 `resolve_existing_path()` / `resolve_write_path()` 进入同一个 root resolver。主要工作区、临时文件、附件和 MCP workspace 写入会在真实 mutation 前调用 `revalidate_write_path()` 或现有目标复验。新文件使用 `create_new`，原子写入在临时文件创建和 rename 前分别复验。MCP `filesystem.*` 与 Unity 工作区资产路径通过 `workspace_path()` 复用同一 resolver。

### 会话完全访问

在桌面端或[已配对网页端](REMOTE_CONTROL.md)为当前项目会话或全局聊天显式确认完全访问后，来自两端的该会话任务都可使用授权。网页端切换时须核对会话身份，开启需要再次确认，运行期间锁定。配对本身不授予完全访问。

授权只保存在会话内存中。[执行层](../src/store/runtime/executionFullAccess.ts)核对提交时与当前的授权、会话代次、Turn 和 Run 归属，独立于模型参数向原生工具传递 `fullAccess`。新会话、重启恢复和带 `suppressFullAccess` 的提交不继承该权限。只读请求和计划编写保留原有限制。

全局聊天保留原有全局会话标识和空的项目路径。经授权的本机文件任务通过 `get_chat_temp_root` 取得会话专属临时目录，作为文件工具和一次性命令的默认工作目录。普通问答不加载这个目录。只读调查可以列目录、搜索和读取文件，执行任务才可写入或请求删除、运行命令。项目索引、项目会话管理和交互式终端等项目工具仍需要工作区。

对于支持完全访问的内置文件工具和 `run_command`，[原生路径解析](../src-tauri/src/trusted_execution.rs)允许工作区外的本机绝对路径，以目标所在卷的根目录校验。相对文件路径仍从项目解析。外部文件直接读取原件，修改和删除按原件的绝对路径核对版本。补丁、隔离测试、PTY 和 MCP 保留各自的范围限制。

一次性命令可指定工作区外的绝对工作目录、参数和重定向目标。命令预检与执行都以同一目录加载权限规则。项目会话使用原工作区，全局聊天使用当前会话临时目录。禁止规则和不支持的动态展开仍然生效。破坏性操作逐次审批。完全访问不会提高 MAIN 在操作系统中的账户权限。

### Mac 系统授权等待

桌面运行时执行普通 `run_command` 时，[原生观察器](../src-tauri/src/command_permission/macos.rs)在进程运行数秒后按需查看近期系统授权事件。必须能把同一系统进程、同一请求的调用来源和弹窗配对，确认负责应用是本次 MAIN，实际访问者仍属于这条命令的进程组。系统日志格式和可见性可能变化。单凭命令耗时、输出文字或其他应用的弹窗均不会暂停计时。交互式终端、独立文件工具和外部 MCP 服务不在观察范围内。

等待期间保留原命令。[运行时](../src/store/runtime/commandPermissionWait.ts)与[原生进程](../src-tauri/src/command_permission.rs)只从本次执行预算中扣除有持续观测支持的等待时间。系统答复后继续使用剩余时间，最终依据真实的进程结果验收。拒绝不会自动重放命令。观察中断时回到有界超时，用户停止和明确的运行总时限仍生效。观察器不写系统授权，不向模型或手机发送原始系统日志、进程号或请求标识。

mutation-adjacent revalidation 能显著缩窄 symlink/rename 竞态窗口，但在没有 OS capability 的情况下不能数学上消除外部 TOCTOU。文件删除等高风险操作仍需要自己的最终目标复核。没有迁移到统一入口的功能也不能仅凭模块名称宣称受到同等约束。

## 一次性测试

普通工作区 Execute 可以直接选择 `run_isolated_test`。[调用侧](../src/lib/runtime/isolatedTest.ts)用本轮真实的读取或写入回执给每个源文件绑定版本。测试文件只在临时目录内创建。要求长期保留的回归文件继续使用工作区编辑工具。

源码按工作区相对路径复制，测试工程中的文件引用要按工程文件的位置解析。首次调用提供 `files` 或 `sources`。继续修正时，`retry_from` 可引用同一次运行和尝试中已完成检查的 `test_id`。MAIN 从[已核对的输入](../src/lib/runtime/isolatedTestFixture.ts)重建临时文件，先按 `files` 新建或替换文件，再按 `edits` 的顺序逐处替换唯一匹配的文本。源码路径、输出预期和超时可以沿用或更新。命令和目的每次都要明确提供。用户审批看到的是本次完整输入。

重试重新核对源码版本、命令和权限，使用新目录。上次进程对文件的修改、构建产物和批准不会随输入恢复。输入记录缺失、归属不符、摘要不同或替换位置不唯一时，不执行该次命令。可以重新提供明确的输入。

[原生执行器](../src-tauri/src/isolated_test.rs)在创建目录前核对工作区、源文件版本清单、临时文件内容、命令、参数和当前权限判定。按 Shell 策略逐次核准，已有的会话自动审批只能在其授权范围内签发本次请求的批准。不能把旧命令的同意复用到别的脚本。拒绝规则、用户要求的人工审批、路径约束和禁止读取或执行的限制仍然有效。

执行时只复制核对过的源文件，使用独立工作目录和工具缓存。目录分离方便清理，脚本仍然拥有本机进程权限。退出、失败、取消或超时后，先处理进程树，再移除自有目录并核验。重启时只处理[所有权记录一致且不再被占用](../src-tauri/src/isolated_test/storage.rs)的目录。无法确认清理时保留告警，绝不按工作区目录名推断临时文件归属。

## MCP 派发前复核

模型请求中的工具目录可能早于最新配置。[执行层](../src/store/runtime/executionAuthorizationContext.ts)在派发前重新检查取消信号、服务和工具开关、风险策略、Unity 路由及服务身份。移除服务或更换 stdio 的命令、参数、工作目录后，旧目录中的同名工具不能沿用原授权。

[MCP 客户端](../src/lib/mcpClient.ts)在建立连接、初始化和重试等异步边界复核。遇到 `MCP_TOOL_REVOKED` 时停止派发，不能用旧配置重试。已经发出的操作仍需核实结果。

## Skill 外部只读目录

[技能目录](../src/lib/agentSkills.ts)只提交当前模型可见的个人技能和已安装技能包的真实根目录。[原生入口](../src-tauri/src/lib.rs)独立核验并规范化这些路径。默认权限下，`list_directory` 可列出获准目录，前台和后台 `run_command` 的预检与执行可接受目录内的只读路径参数，例如解释器要读取的脚本。

这个例外不允许把外部目录设为工作目录、修改其中的文件、把输出重定向到该目录或经符号链接逃逸。命令仍需独立审批。路径检查仅覆盖 MAIN 能识别的参数，无法约束外部程序内部的所有 I/O。另见[技能包与本地图片模型](GLOBAL_SKILL_PACKAGES.md#local-image-models)。

## Shell 结构与权限

[工具参数规范化](../src/lib/toolCallNormalization.ts) 可以把单个合法的前置 `cd 子目录 && 命令` 转换为结构化 `cwd` 和命令。动态表达式、越界路径及无法安全拆分的形式不会据此取得执行权。Rust 仍会解析真实目录，拒绝留在 Shell 内的目录切换。

Shell 在规则匹配前解析整条命令及每个 segment。无工作区上下文的 `inspect_shell_command()` 继续拒绝绝对路径。默认权限和自动审查下，已绑定工作区的预检与执行复用同一解析器。绝对路径参数需规范化后落在工作区内（含根目录），或符合上述 Skill 只读例外。此检查不改写命令，也不代替 allow/ask/deny 审批。以下形式会被拒绝。

- NUL、引号外换行、反斜杠续行、未闭合引号或不完整转义。只有带引号的参数可包含换行。
- 未加引号的 `*`、`?`、`[` 路径模式。命令位置的 `[ … ]` 和 `[[ … ]]` 条件测试单独报告为 `BracketTest`，同样拒绝执行。
- 命令替换、变量展开、在 Shell 文本中用 `&` 启动后台进程和其他不支持的控制操作符。
- 嵌套 shell、`eval` / `source`、命令内 `cd` / `pushd` / `popd`。
- 未绑定或超出允许范围的绝对路径参数、home 展开、`..` 路径逃逸。
- heredoc、进程替换、任意描述符操作等危险重定向。

[工具说明](../src/lib/toolSchemas.ts)在调用前给出可用写法。查工作区路径用 `glob_search(pattern)`，每次传一个相对模式。搜索内容用 `grep_search(query, path?)`。Shell 检查单个文件可用 `test -f src/a.ts`。需要程序匹配模式时，用 `find src -name '*.ts'` 或 `grep -r --include='*.ts' 'TODO' src`。引号使程序收到模式原文，`ls '*.ts'` 不会列出匹配文件。

创建 JSON、脚本或测试数据文件时，直接向 `write_file(path, content)` 提交完整文本。修改已有文件的一处或多处内容可分别用 `replace_in_file` 或 `apply_patch`。程序需要多行标准输入时，用 `run_command.input` 传入，命令本身保持单行。将 heredoc 拆成多条命令会丢失输入关系。[当前工具列表](../src/store/runtime/executionProviderRequestPolicy.ts)按本次可用的工具提示选择，文件写入和程序运行各自经过授权与校验。

普通重定向目标须为工作区相对路径。标准输出和标准错误之间的复制（如 `2>&1`）以及当前平台的空设备（Unix 的 `/dev/null`、Windows 的 `NUL`）有专门处理。Unix 的 `NUL` 仍是普通工作区文件。允许一种重定向不代表管道能证明上游测试成功。

结构检查通过后，`PermissionGuard` 再结合 `.MAIN/permissions.yaml`、默认规则和精确 approval 决定 allow、ask 或 deny。策略匹配不能只检查整串文本的第一个命令。每个 pipeline / `&&` / `||` / sequence segment 都需要决策。

内置 `run_command`、普通 Agent PTY 输入、hooks、MCP `git.*` / `terminal.run` 和 runtime verifier 在执行前复用 `prepare_trusted_shell_execution()` 或 `execute_trusted_shell()`。它们重新解析命令、验证 canonical 工作目录，并对可识别为路径或已经存在的 argv 目标及每个重定向目标按各自获准的根目录检查路径和符号链接。该检查只约束 shell/argv 中 MAIN 能识别的路径。它不能证明任意外部程序的全部内部文件访问都留在工作区内。

路径复验保留已解析 argv 中有意义的空格，不能把带尾空格的文件名裁剪成另一路径。原始和 canonical workspace 根拼写使用同一个 resolver。除上述完全访问的情形外，其他绝对重定向目标继续拒绝。

## 专用检查与通用命令

[Unity C# 静态检查](../src/store/runtime/executionCSharpCompilation.ts) 可在允许工作区读取和编译、但不允许启动 Editor 的情况下使用。[原生检查](../src-tauri/src/unity_dotnet_compile.rs) 先核对工作区和实际工程根目录的权限，解析本地程序集和源码，在临时目录用已安装的 SDK 调用 Roslyn。它不运行项目 MSBuild 任务、分析器、生成器或产物。普通 `dotnet build` 仍作为实际项目命令独立判断。

引擎离线不自动阻止不依赖 Editor 的操作。反过来，静态编译通过不能证明 Editor 或 Play Mode 行为。工具链缺失、引用不可用和执行时版本变化都不能作为通过依据。

## 命令执行结果与回收

一次性命令的结构化结果包括 command、success、exit code、stdout、stderr、timed out、duration，以及 stdout/stderr 各自的 truncation 标志。受信任 Shell 默认分别保留最多 1 MiB stdout 和 1 MiB stderr，任一流被截断都必须独立标记。

普通命令可通过 `run_command(background=true)` 交由[后台作业管理](../src/store/runtime/executionCommandJob.ts)。使用 `wait_command_job` 传入 `job_id` 和 `action="wait"` 或 `"cancel"`，核对 Session、Turn 和 Run 归属。`running` 不能证明命令完成。正式验证调用 `execute_validation` 拒绝后台模式。

Unix 下命令在独立进程组中运行。超时时 Rust 终止完整进程组并 wait/reap 主进程。内置 `run_command` 拒绝开发服务器、watch 等长驻命令。反馈只能引用当前可用的工具，不能引导模型调用未提供的终端。

[普通命令采集](../src-tauri/src/command_capture.rs)按输出流保留完整行。超限时优先保留开头、部分诊断及其后续行、结尾，并标出缺口。无法安全保留的超长单行可以整行舍弃。采集阶段遮盖可识别的凭据，遇到无法安全分段的敏感记录可拒绝返回整条流。专用检查继续使用其原有精确输出和版本校验。

对于较长的失败输出，模型可以从短预览取得结果编号，再通过 [`read_command_output`](../src/store/runtime/executionCommandDiagnostics.ts) 按流、字面量和 UTF-16 偏移查询保留的部分。身份由运行时从当前会话、回合、主运行及对应命令回执中解析。读取前后复核权限。读取正文不授予源码可见范围或写入权，不改变命令退出状态和验证结论。相同内容不能靠更换编号重复计入新进展。保存范围和清理时间见[会话持久化](SESSION_PERSISTENCE.md#失败命令的短期记录)。

命令非零退出、超时或 MCP permission failure 都是操作级证据。MCP 权限拒绝保留为 `success=false, resultKind=blocked` 的结构化结果和 Trace。TypeScript 必须把它纳入恢复或 `completed(resultKind=error|partial|blocked)`，不能创建应用级 `run.failed`。

## PTY

PTY 以 `sessionKey` 隔离，提供 spawn、write、resize、增量读取、tail、status 与 close。写入完成命令时仍经过 Shell permission preflight。

`close_pty` 先从管理器移除精确 Session，再 shutdown、kill/wait 子进程，返回 `sessionKey`、是否实际关闭、pid 与 exit code。关闭不存在的 key 是幂等 no-op，不得误杀其他 Session。

## 应用管理的网络请求

已经迁移的 `proxy_request` / detailed proxy、chat stream、`web_search` / `web_fetch` / raw fetch 都使用 root `network_guard`。这些入口核对精确来源，要求协议、规范化后的主机名和实际端口全部匹配。

- 默认只允许无内嵌凭证的 public HTTP(S) 目标。DNS 为空、混有私网/loopback/link-local/metadata 地址时 fail closed。
- 允许虚拟 DNS 的域名授权可兼容代理返回的 `198.18.0.0/15` 地址。直接以该网段 IP 为目标仍会拒绝。
- 用户明确配置的本地模型或本地 MCP origin 可以获得窄范围 local grant，允许 loopback、RFC1918 或 IPv6 ULA。metadata、link-local、multicast 与 unspecified 地址仍被拒绝。
- caller 提供的 header 名和值先做严格解析。`Host`、`Content-Length`、`Transfer-Encoding`、`Connection`、`Proxy-Connection`、`Keep-Alive`、`Upgrade`、`TE`、`Trailer` 与 `Expect` 由 trusted transport 唯一管理，caller 设置任意一个都 fail closed。
- 每个 DNS 结果在连接前重新验证并 pin 到实际连接。每个 redirect hop 都重新解析、校验和 pin，降低 DNS rebinding 风险。
- reqwest 自动重定向关闭。最多逐跳处理 8 次，每一跳重新做 origin、DNS 与地址校验。
- 同源跳转沿用原 exact-origin grant。跨 origin 跳转只能为新的 public origin 建立不继承本地例外和凭证的窄 grant。HTTPS 不得降级到 HTTP，未改写为 GET 的请求体不得跨 origin 转发。跨 origin header 不使用“只删已知密钥”策略，而是只保留 `Accept`、`Accept-Language`、`Accept-Charset`、`User-Agent`、`Range`、`Cache-Control`、`Pragma`、`If-Match`、`If-None-Match`、`If-Modified-Since`、`If-Unmodified-Since` 和 `Content-Type`。认证、Cookie、API key、`Origin` / `Referer` 及未知自定义头全部剥离。
- curl 只对首个已授权目标提供传输回退，不自动跟随重定向、禁用代理，并用已验证地址固定 DNS 解析。
- Brave Search API 与 SearXNG 通过专用 `send_guarded_api_get_no_redirect` 发起 GET 请求：禁用自动与手动跳转，所有 `3xx` 响应直接以 `NETWORK_GUARD_DENIED` 拒绝且不发起第二次请求，DNS 结果在连接前复验并固定。`X-Subscription-Token` 纳入跨 origin 敏感头列表。
- SearXNG 的本地/局域网例外仅对用户明配的协议、主机、有效端口和规范化后的精确 `/search` 路径授予 `NetworkGrant::for_explicit_local_origin` 并附加路径校验（拒绝内嵌凭据、query 与 fragment，公网实例强制 HTTPS）。普通搜索结果、`web_fetch`、官方文档与远端输入均不获得该例外。
- `web_fetch` 与 `fetch_page_raw` 在触发 `r.jina.ai` 回退前通过 `should_allow_jina_fallback` 核验目标与错误原因：遇到 `NETWORK_GUARD_DENIED`、显式取消/中止或本机/私网/元数据/带凭据目标时直接返回错误，不将 URL 转交第三方；公开 GitHub URL 专用读取逻辑保持不变。搜索结果统一过滤超长、非 HTTP(S)、带凭据与本机/私网/元数据 URL。

网络拒绝使用 `NETWORK_GUARD_DENIED` 边界返回给上层。上层可以换策略或给出受阻结论，但不能自动放宽 origin。

## 变更验证

按改动所触及的边界选择测试，同时验证正常操作仍可执行，真实越界仍会被拒。

- path traversal 与 symlink escape。
- 外部技能可读脚本、越界写入与链接逃逸。对照[脚本加载](../tests/node/runtime-chat-artifact.test.mjs)以及原生 Shell 测试。
- [MCP 权限撤销](../tests/node/runtime-mcp-tools.test.mjs)与[已配对会话切换权限](../tests/node/remote-control-session.test.mjs)。
- 多 segment Shell、展开、nested shell 和 redirection。
- 非零退出、双流截断、超时后的进程组回收。
- PTY key 隔离与 close 幂等。
- DNS 混合答案、metadata 地址、本地模型例外。
- search API 禁跳转（301/302 零二次请求）、`X-Subscription-Token` 敏感头、SearXNG 子路径与路径边界、Jina Reader 拒绝转发本机/私网/已拒绝目标。
- caller 路由/分帧 header 拒绝，redirect 逐跳校验，以及跨 origin safe-header allowlist。

仓库根目录可用 `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib trusted_execution::tests` 运行原生路径与 Shell 测试。确定性证据如何固化见 [测试、Trace 与 Replay](TESTING_AND_REPLAY.md)。
