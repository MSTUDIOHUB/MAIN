# MAIN 手机远程控制与网页工作台

电脑运行 MAIN，浏览器负责显示和提交操作。手机与电脑可以分别打开不同会话，查看同一会话时共用消息、计划和执行结果。手机的当前面板、输入草稿与电脑相互独立。关闭网页不会停止已经在电脑上运行的任务。

## 连接与权限

1. 在电脑端「系统设置 → 手机远程控制」填入可信的中继地址，点击「连接并生成二维码」。MAIN 会先检测服务器，只有私有中继才需要在电脑端填写邀请码。已连接的电脑可以直接点击「生成配对二维码」。
2. 用自己的手机相机在五分钟内扫码并打开链接。直接打开中继首页也可查看引导，但只有配对链接才包含一次性凭据。使用已有中继无需 Cloudflare 账号、Wrangler 或安装 PWA。推送单独启用。需要自建服务时参见[中继部署指南](../cloud-gateway/remote-relay/CLOUDFLARE_SETUP_ZH.md)。
3. **所有已配对设备（包括升级前已经配对的设备）默认能访问 MAIN 中的全部项目和全局聊天。** 手机可以操作后台项目、修改文件、提交和推送代码，请只在自己的设备上配对。项目从 MAIN 移除后无法继续访问。全局聊天不关联项目文件。
4. 在「已配对设备」中检查并移除不再信任的设备。离线移除会先在本机禁用，重连后等待中继确认。清除浏览器数据只会清除本地副本。中继的注册策略只控制哪些电脑能注册，不授予访问已注册电脑的权限。

| 范围 | 网页可用操作 | 核对方式 |
| --- | --- | --- |
| 项目、文件与画布 | 浏览目录和图片、分段读文件、定位行、引用项目文件、读取及保存画布 | 只接受项目内相对路径，画布按版本保存 |
| Git 与撤销 | 查看状态与差异、新建分支、提交全部、推送、撤销有完整文件快照的变更 | 提交和推送分开确认，仓库内容或目标变化时重新核对 |
| 技能、知识库、主题和语言 | 启停技能、创建与启停知识库、重建索引、引用资料、修改主机主题和语言 | 可能修改全局配置。「连接与通知」里的网页主题仅影响当前浏览器 |

配对不会代替 MAIN 运行中的工具审批、计划批准和问卷回答。输入栏盾牌可为当前会话开启自动审查。已经暂停的请求需要在审批卡片中明确选择，例如「开启自动审查并批准」。桌面控制和破坏性操作仍须逐次审批。网页不提供交互式终端。

远控关闭时，正常桌面关闭流程仍然可用。只有开启远控、选择关窗驻留且托盘可用时，才尝试保留后台窗口。

## 跨屏操作

- 侧栏中点项目名可以展开或收起该项目的会话，点会话名进入对话。点其他项目右侧的箭头可以切换项目并打开完整列表。切换会话、折叠屏幕或收到新消息时，其他项目和聊天分组保持原来的展开状态。
- 运行时，输入框上方的 Capsule 显示当前活动。点 M 查看本轮最近的模型反馈，点清单图标跟踪任务。可收起为圆形 M，再点恢复。需要审批或回答问题时，操作区会自动展开。
- 项目会话输入栏的 `<>` 打开「引擎 API」。选择版本后，电脑会按需获取索引，并在当前项目中启用该手册。再次点引擎图标可暂停或恢复。空间不足时入口收进「＋」。要切换自动、计划、对话或执行，点「＋」里的「任务模式」。
- 展开内屏可同时查看项目、对话和工具。宽度足够时文件与工具分别停靠，可拖动分隔条或用方向键调宽。右栏默认关闭，再点同一图标或点面板的关闭图标即可收起。窄屏使用单面板，在面板中遇到待审批任务可点盾牌回到对话。侧栏的手机图标打开「连接与通知」，可选自动、紧凑多栏或专注布局，默认跟随 MAIN 主题。
- 聊天区沿用桌面回合的执行记录分组，连续读取文件默认合并收起。展开「本轮活动」查看详情，点击文件链接或变更摘要打开右栏。
- 项目对话中，桌面有任务清单的回合会在手机上显示同一张任务卡。任务卡默认展开，可独立收起，进度和验证状态随电脑更新，结束后保留在最终回复上方。普通问答和全局聊天不会自动生成任务清单。
- 图标按钮保留悬停提示和读屏名称。消息、文件名、状态、审批正文和危险操作确认仍显示文字。布局变化保留当前草稿、问卷和所选文件。草稿只在打开的页面内存中，刷新或系统回收页面可能丢失未发内容。
- 支持新建、重命名、从已完成回合分叉、返回来源、删除空闲会话、项目置顶和加载更早消息。可将历史输入文字追加到草稿再编辑。删除电脑正在查看的会话前需在电脑上先切走。
- 支持选择已配置的模型与模式、图片、文件和知识库引用、联网搜索、优先协作、排队、引导、停止、子智能体状态和停止、计划审阅与修订、问卷和工具审批。发送失败会保留草稿。回执不明时先核对会话状态，尤其是提交和推送。
- 画布可切换、新建、改名、拖动节点、添加笔记及项目文件、双指缩放和保存。主机按版本检查保存请求。冲突时保留网页草稿，重新加载前先保留需要的内容。
- 本版尚未覆盖桌面全部高级设置、技能安装、画布素材和复杂节点编辑、直接改写并重试原回合、多主机切换及跨主机重启的视图恢复。系统授权和凭据配置仍在电脑上处理。

## 数据与执行边界

[连接预检](../src-tauri/src/remote_probe.rs)只访问所填地址的 `/health`，不带房间号、令牌或邀请码。不同中继分别保存主机凭据。新版 MAIN 需配套支持二维码注册回执的中继，在桌面确认连接且中继确认登记后才显示二维码。自建服务应先更新 Worker 和网页资源，再更新桌面程序。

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
node --test tests/node/remote-control*.test.mjs
node --test --test-concurrency=1 remote-web/tests/*.test.mjs
(cd src-tauri && cargo check --locked && cargo test --locked --lib -- remote_ tests::pty_ tests::parse_git_ tests::git_ terminal_utf8_tests::)
```

双浏览器联调使用本地 Worker、SQLite、加密 WebSocket 和真实桌面 Store。原生文件、Git 与系统存储在该场景中使用测试替身，原生逻辑另用 Rust 测试验证。上线前仍需在打包的 MAIN 和实体设备上验证折叠、软键盘、休眠唤醒、托盘、真实模型及锁屏推送。
