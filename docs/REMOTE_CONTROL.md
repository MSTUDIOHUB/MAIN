# MAIN 手机远程控制与网页工作台

电脑运行 MAIN，浏览器负责显示和提交操作。手机与电脑可以分别打开不同会话，查看同一会话时共用消息、计划和执行结果。手机的当前面板、输入草稿与电脑相互独立。关闭网页不会停止已经在电脑上运行的任务。

## 连接与权限

在「系统设置 → 手机远程控制」选择连接方式。需要切换时先关闭当前连接。两种方式分别配对，切换不会改写已保存的中继地址和邀请码。新安装的 MAIN 不预填中继地址，也不会自动开启直连。

### 局域网直连

1. 电脑和手机接入同一可信局域网。电脑可以接网线，手机连接同一子网的 Wi-Fi。选择「局域网直连」，选中与手机同网的本机 IPv4 地址，点击「开启直连并生成二维码」。无需部署中继或提供公网地址。
2. 用系统相机在五分钟内扫码，用系统浏览器打开。首次连接时，本机自签 HTTPS 证书可能触发浏览器提示。核对地址，并逐字节比对手机证书详情和电脑设置页的完整 SHA-256 指纹。指纹不符、无法查看或浏览器不支持信任该证书时，请停止连接并改用可信云中继。
3. 同一地址再次开启时，已配对浏览器可以直接打开设置页所示的 HTTPS 地址。更换 IP 后需重新扫码。关闭直连会断开设备并使未使用的二维码失效，重启 MAIN 后需手动开启。
4. 扫码后网页打不开时，检查是否用了访客 Wi-Fi、是否开启了设备隔离、系统防火墙是否允许 MAIN 在可信局域网接收入站 TCP 17321。不要向公网转发端口。电脑切换网络后，若检测到地址失效或子网掩码改变，MAIN 会停止直连。连接可信网络后，刷新地址再开启。

直连由电脑提供手机网页和加密连接，不经过 Cloudflare。直连不提供 Web Push。已启用的 Bark 和 ntfy 仍会按设置向各自服务发送通知。模型、网络搜索等功能仍使用电脑原有的网络配置。

### 云中继

首次自建可点击「Cloudflare 自建指南」。在 Cloudflare 准备 `workers.dev` 子域名，并在控制台 **管理账户 → 设置 → 访问管理 → 账户 API 令牌**（`https://dash.cloudflare.com/?to=/:account/api-tokens`，或 **个人资料 → API 令牌**）点击 **创建令牌**（可选 **Edit Cloudflare Workers** 模板，或从头开始添加 **Workers 脚本：写入/编辑** 与 **账户设置：读取** 权限，仅限目标账户）。把子域名填入 MAIN，点击「一键部署」，核对完整地址后确认。桌面端会创建新 Worker，上传内置网页和中继，生成并保存专属邀请码。检查通过后自动连接并显示二维码。若该地址已部署过 MAIN 中继（包括先前通过终端 `wrangler deploy` 部署的实例），可直接点击「一键更新中继」或在冲突提示后切换为更新模式，MAIN 会校验 `/health` 与 `RemoteRoom` 绑定并保留原有邀请码、推送密钥与配对数据（通过 `?bindings_inherit=strict` 且不重跑首版 `migrations`）。验证通过的令牌保存在本机加密凭证存储中供后续一键更新复用，不会发给模型，可随时在 MAIN 中清除或替换，也可在 Cloudflare 撤销。详见[一键部署与手动维护](../cloud-gateway/remote-relay/CLOUDFLARE_SETUP_ZH.md)。

使用已有中继时按以下步骤连接。

1. 选择「云中继」，填入可信的中继地址，点击「连接并生成二维码」。MAIN 会先检测服务器，只有私有中继才需要在电脑端填写邀请码。已连接的电脑可以直接点击「生成配对二维码」。
2. 用自己的手机相机在五分钟内扫码并打开链接。直接打开中继首页也可查看引导，只有配对链接才包含一次性凭据。使用已有中继无需 Cloudflare 账号、Wrangler 或安装 PWA。推送单独启用。需要自建服务时参见[Cloudflare 中继部署指南](../cloud-gateway/remote-relay/CLOUDFLARE_SETUP_ZH.md)。

### 配对与授权

**所有已配对设备（包括升级前已经配对的设备）默认能访问 MAIN 中的全部项目和全局聊天。** 手机可以操作后台项目、修改文件、提交和推送代码，请只在自己的设备上配对。项目从 MAIN 移除后无法继续访问。全局聊天不关联项目文件。

在「已配对设备」中检查并移除不再信任的设备。直连设备移除后立即失效。云中继设备离线移除时会先在本机禁用，重连后等待对应中继确认。清除浏览器数据只会清除本地副本。中继的注册策略只控制哪些电脑能注册，不授予访问已注册电脑的权限。

| 范围 | 网页可用操作 | 核对方式 |
| --- | --- | --- |
| 项目、文件与画布 | 浏览目录和图片、分段读文件、定位行、引用项目文件、读取及保存画布 | 只接受项目内相对路径，画布按版本保存 |
| Git 与撤销 | 查看状态与差异、新建分支、提交全部、推送、撤销有完整文件快照的变更 | 提交和推送分开确认，仓库内容或目标变化时重新核对 |
| 技能、知识库和语言 | 启停技能、创建与启停知识库、重建索引、引用资料、修改主机语言 | 可能修改全局配置。手机端主题独立保存在当前浏览器，支持与电脑端相同的预设配色，不同步或修改电脑端主题 |

配对不会代替 MAIN 运行中的工具审批、计划批准和问卷回答。点击输入栏的盾牌可选择「默认」「自动审查」或「完全访问」（均同步电脑端状态；开启完全访问前需二次确认，运行期间锁定，且重启 MAIN 后失效）。已经暂停的请求需要在审批卡片中明确选择。勾选「同时开启本会话自动审查」只会改变待提交范围，点「开启自动审查并批准」后才生效。桌面控制和破坏性操作仍须逐次审批。重启恢复仍不继承完全访问。网页不提供交互式终端。

远控关闭时，正常桌面关闭流程仍然可用。只有开启远控、选择关窗驻留且托盘可用时，才尝试保留后台窗口。

## 跨屏操作

- 侧栏中点项目名可以展开或收起该项目的会话，点会话名进入对话。点其他项目右侧的箭头可以切换项目并打开完整列表。切换会话、折叠屏幕或收到新消息时，其他项目和聊天分组保持原来的展开状态。
- 运行时，输入框上方的 Capsule 显示当前活动。点 M 查看本轮最近的模型反馈，任务进度在对话区的清单中查看。可收起为圆形 M，再点恢复。需要审批或回答问题时，操作区会自动展开。轻触卡片左下角的红色圆形停止键可查看结束说明，确认后才会提交。
- 显示「等待 Mac 授权」时，请到 Mac 上查看系统弹窗。MAIN 会保留正在等待的命令，允许后自动继续。手机只显示提醒，无法代替系统授权。已启用通知的设备可收到提醒，同一命令的同类等待只推送一次。通知正文不包含目录路径、工具名或命令内容。局域网用户更新电脑端后刷新网页即可，自建中继需同步更新 Worker 和网页资源。
- 项目会话输入栏的 `<>` 打开「引擎 API」。选择版本后，电脑会按需获取索引，并在当前项目中启用该手册。再次点引擎图标可暂停或恢复。空间不足时入口收进「＋」。要切换自动、计划、对话或执行，点「＋」里的「任务模式」。
- 从「＋ → 任务模式」选择「计划」，只作用于下一条指令。单独使用 `/问我`、`/询问` 或 `/grill-me` 先澄清需求，同时选中计划模式才会在访谈后起草计划。审阅时可「批准并执行」或「补充或修改」。填写意见后批准按钮会停用，提交后重新审阅。当前会话生成计划后，标题栏会出现「计划」按钮，点击即可查看详情。
- 在项目会话使用 `/协作`。`/计划` 和 `/协作` 互斥，需要先审阅时可勾选「批准后开启多会话协作」。主会话决定如何分工并核对修改，手机侧栏可展开成员，轻触先预览，再进入只读记录。本批暂停新增子智能体，结束后沿用原偏好。停止按钮会停止整批协作。
- 同一会话中的电脑和手机共享「联网搜索」和「子智能体」开关。发送、排队和重新连接后，手机按该会话的设置显示高亮。运行期间已选中的「子智能体」保持高亮，本轮结束后可以更改。开关只影响后续指令，已排队的消息保留提交时的设置，文字引导不会改变进行中的任务。实际搜索和委派情况以活动记录为准。
- 连接不支持开关同步的旧版电脑时，手机只在当前页面按会话保留选择。云中继网页由你部署的 Worker 提供，电脑和云端网页都更新后才能使用双向同步。
- 展开内屏可同时查看项目、对话和工具。宽度足够时文件与工具分别停靠，可拖动分隔条或用方向键调宽。右栏默认关闭，再点同一图标或点面板的关闭图标即可收起。窄屏使用单面板，在面板中遇到待审批任务可点盾牌回到对话。侧栏的「设置」或手机图标打开「连接与通知」，可选自动、紧凑多栏或专注布局；网页主题默认跟随当前设备系统，与电脑端独立，可选择与电脑端相同的预设配色（浅色 / 深色 / 纯黑强调色）。
- 「文件」支持代码高亮、Markdown、JSON/JSONC、CSV/TSV 和 SVG，能切换到原文。长文件分段读取，JSON 和 SVG 仅在当前窗口包含完整文件时渲染。PNG、JPEG、GIF、WebP、BMP、ICO、AVIF 和 ICNS 图片限 8 MiB，主机提取 ICNS 内嵌的 PNG，macOS 主机还能转换旧式图标。其他二进制文件请在电脑上打开。
- 聊天区按回合显示标题、状态和用时，连续读取文件默认合并收起。展开「本轮活动」查看详情，点击文件链接或变更摘要打开右栏。子智能体的数量和进度随电脑更新，点击记录可展开该回合的子智能体详情。若启用子智能体后没有启动子智能体，网页会显示电脑记录的原因。
- 项目对话中，桌面有任务清单的回合会在手机上显示同一张任务卡。任务卡默认展开，可独立收起，进度和验证状态随电脑更新，结束后保留在最终回复上方。普通问答和全局聊天不会自动生成任务清单。
- 图标按钮保留悬停提示和读屏名称。消息、文件名、状态、审批正文和危险操作确认仍显示文字。布局变化保留当前草稿、问卷和所选文件。草稿只在打开的页面内存中，刷新或系统回收页面可能丢失未发内容。
- 支持新建、重命名、从已完成回合分叉、返回来源、删除空闲会话、项目置顶和加载更早消息。可将历史输入文字追加到草稿再编辑。删除电脑正在查看的会话前需在电脑上先切走。
- 支持选择已配置的模型与模式、图片、文件和知识库引用、联网搜索、子智能体、排队、引导、停止、子智能体状态和停止、计划审阅与修订、问卷和工具审批。发送失败会保留草稿。回执不明时先核对会话状态，尤其是提交和推送。
- 画布可切换、新建、改名、拖动节点、添加笔记及项目文件、双指缩放和保存。主机按版本检查保存请求。冲突时保留网页草稿，重新加载前先保留需要的内容。
- 本版尚未覆盖桌面全部高级设置、技能安装、画布素材和复杂节点编辑、直接改写并重试原回合、多主机切换及跨主机重启的视图恢复。系统授权和凭据配置仍在电脑上处理。

## 数据与执行边界

[局域网服务](../src-tauri/src/remote_lan_server.rs)只监听选定的本机私有 IPv4 地址，接收同子网连接，校验 Host 和 WebSocket Origin。浏览器只能请求[构建时嵌入的手机网页资源](../scripts/build-remote-lan.mjs)和当前房间的手机 WebSocket。[直连主机](../src-tauri/src/remote_lan.rs)复用原有的一次性配对、设备授权、加密帧和审计流程。每个地址的证书和私钥保存在应用数据目录的 `remote-control/lan-<IP>.pem`，请勿分享该文件。证书到期后，下次开启服务时会续签，请重新核对指纹。

[云中继连接预检](../src-tauri/src/remote_probe.rs)只访问所填地址的 `/health`，不带房间号、令牌或邀请码。不同中继分别保存主机凭据。云中继模式需配套支持二维码注册回执的中继，在桌面确认连接且中继确认登记后才显示二维码。自建服务应先更新 Worker 和网页资源，再更新桌面程序。

[协议](../src/lib/remoteControl/protocol.ts)沿用 v1 加密信封。每台设备使用独立密钥，方向与序号参与认证。每个最终传输帧最多 128 KiB，[收发两端](../src/lib/remoteControl/framing.ts)按字节拆分和重组，单条逻辑消息最多 16 MiB。历史按页读取，长文本按需展开，Diff 有单独的显示上限。超限或未取得完整计划时禁止批准。

[网页](../remote-web/src/useRemoteSession.ts)通过 IndexedDB 保存当前配对信息，迁移并删除旧 localStorage 凭据。仅在可信来源打开网页，同源脚本可以访问站点存储。请勿分享配对二维码、链接或浏览器站点数据。[原生主机](../src-tauri/src/remote_control.rs)用 macOS Keychain、Windows DPAPI 或受限文件保存秘密。中继转发加密内容，仍能看到连接和路由元数据。推送只传事件元数据。推送服务接受请求不能证明手机已经显示通知。

[会话适配](../src/store/remoteSessionHost.ts)按项目、会话、代次和运行归属调用已有执行层。[工作台](../src/store/remoteWorkbench.ts)仅处理明确列出的动作，主机检查授权与版本。没有通用原生命令转发。[远程 Git](../src-tauri/src/remote_git.rs)在电脑执行。MAIN 内部的写入锁无法阻止其他进程或 Git 钩子修改仓库。

## 15 项问题与回归入口

| 编号 | 修复后检查项 | 自动化证据 |
| --- | --- | --- |
| 1 | 旧页面不能把消息或停止请求送到另一个会话或新运行 | [命令桥](../tests/node/remote-control-bridge.test.mjs)、[会话](../tests/node/remote-control-session.test.mjs) |
| 2 | 审批绑定当前计划正文和版本，旧版本或缺失正文不能批准 | [会话](../tests/node/remote-control-session.test.mjs)、[网页](../remote-web/tests/workbench.test.mjs) |
| 3 | 暂停时选择重新检查，续接原运行 | [会话](../tests/node/remote-control-session.test.mjs) |
| 4 | 网页纯文本不会带入桌面草稿或未发送附件 | [会话](../tests/node/remote-control-session.test.mjs) |
| 5 | 三条各 12,000 汉字的回复、单行长 Diff 和大命令可分片传输 | [传输](../tests/node/remote-control-stream.test.mjs) |
| 6 | 各设备独立记录同步位置，单端刷新不会吞掉另一端的最终回复 | [双浏览器联调](../remote-web/tests/relay-workspace.test.mjs) |
| 7 | 离线移除在本机生效，重连后等中继确认再显示完成 | [主机](../src-tauri/src/remote_control.rs)、[中继](../cloud-gateway/remote-relay/test/room-lifecycle.test.mjs) |
| 8 | 浏览器只保留一份有效的 IndexedDB 配对凭据 | [网页](../remote-web/tests/workbench.test.mjs) |
| 9 | 关闭远控结束连接与待发通知，已移除项目不再可用 | [主机](../src-tauri/src/remote_control.rs)、[权限](../tests/node/remote-control-workbench.test.mjs) |
| 10 | 同一设备另一标签接管后，旧页暂停自动重连 | [网页](../remote-web/tests/workbench.test.mjs) |
| 11 | 拒绝或超时保留草稿，迟到的回执不会清掉新输入 | [网页](../remote-web/tests/workbench.test.mjs) |
| 12 | 仅按对应运行的真实终态推送，切换、取消、部分完成不会报成功 | [通知](../tests/node/remote-control-stream.test.mjs) |
| 13 | Web Push、Bark、ntfy 分别报告接受、失败和无订阅等状态 | [桌面设置](../tests/e2e/remote-control-receipts.spec.ts) |
| 14 | 配对中断后可重试或重新扫码 | [网页](../remote-web/tests/workbench.test.mjs) |
| 15 | 主机或浏览器落盘失败时不会显示已配对 | [主机](../src-tauri/src/remote_control.rs)、[中继](../cloud-gateway/remote-relay/test/room-lifecycle.test.mjs)、[网页](../remote-web/tests/workbench.test.mjs) |

## 本地复验

在仓库、remote-web 和 cloud-gateway/remote-relay 各自安装依赖，准备 Playwright Chromium。以下命令从仓库根目录执行。

```sh
npm run build
npm --prefix remote-web run build
npm --prefix cloud-gateway/remote-relay run typecheck
npm --prefix cloud-gateway/remote-relay test
node --test tests/node/remote-control*.test.mjs tests/node/remote-lan*.test.mjs
npx playwright test tests/e2e/remote-control-lan.spec.ts tests/e2e/remote-control-onboarding.spec.ts
npm run build:lan && npm run build:relay
MAIN_REMOTE_EMBEDDED=1 node --test remote-web/tests/relay-workspace.test.mjs
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib lan_browser_roundtrip -- --ignored
node --test --test-concurrency=1 remote-web/tests/*.test.mjs
# 在 Chromium 全量检查后补测 WebKit。画布双指缩放用例需要 Chromium 的触摸调试接口。
MAIN_REMOTE_TEST_WEBKIT=1 MAIN_REMOTE_EMBEDDED=1 node --test --test-concurrency=1 --test-skip-pattern='pinching does not drag a node' remote-web/tests/*.test.mjs
(cd src-tauri && cargo check --locked && cargo test --locked --lib -- remote_ tests::pty_ tests::parse_git_ tests::git_ terminal_utf8_tests::)
```

直连联调用一次性测试证书和回环地址运行原生 HTTPS/WSS 服务。Chromium 限定信任测试公钥，验证配对、收发、重连、接管、二维码单次使用和撤销。手机端源码变动后可运行 `npm run build:lan` 再编译 Rust。

云中继双浏览器联调使用本地 Worker、SQLite、加密 WebSocket 和真实桌面 Store。`MAIN_REMOTE_EMBEDDED=1` 会直接使用[构建脚本](../scripts/build-remote-relay.mjs)生成的内置包。[部署测试](../src-tauri/src/remote_deploy_test.rs)通过回环地址模拟 Cloudflare，检查账户、凭据、分批上传、发布及中断恢复，不操作真实账户。原生文件、Git 与系统存储在该场景中使用测试替身，原生逻辑另用 Rust 测试验证。上线前仍需在打包的 MAIN 和实体设备上验证折叠、软键盘、休眠唤醒、托盘、真实模型及锁屏推送。
