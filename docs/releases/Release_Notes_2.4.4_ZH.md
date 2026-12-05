# MAIN 2.4.4 发布说明

本次构建日期：2026-11-29

版本跨度：2.4.3 → 2.4.4

MAIN 2.4.4 内置打包级无头浏览器运行时、新增系统排障／TDD／代码审查核验三项内置工程实践 Skills、完善多协议 Token 用量统计与瞬时请求失败自动重试机制，并将 macOS 分发收敛为 Apple Silicon 专用构建。

## 主要更新

### 内置无头浏览器运行时与桌面端打包升级

- 新增打包阶段无头浏览器运行时暂存与校验脚本（`stage-browser-runtime.mjs`、`smoke-browser-runtime.mjs`、`sign-browser-runtime-mac.mjs`），随桌面安装包预置 Node.js、Playwright Core 与 Chromium Headless Shell，应用本地页面验证无需再额外下载浏览器。
- 强化桌面控制前置校验（`executionDesktopValidation`）：执行前必须具备明确用户请求或已批准的桌面验证计划，并校验可观察断言与交互步骤完整性。
- macOS 桌面构建与公开分发正式收敛为 **Apple Silicon（`aarch64-apple-darwin`）专用包**（更新 `build.rs`、`build-desktop.yml` 与安装发布文档），并在 GitHub Actions 打包后执行原生适配器无头浏览器验证。

### 内置工程实践 Skills（系统排障、TDD 与审查核验）

- 新增 `builtinEngineeringSkills`，内置三项可配置工程方法论 Skill：
  - `systematic-debugging`：强调先复现定位根因、沿调用链溯源与三次修复失败熔断。
  - `test-driven-development`：遵循 RED-GREEN-REFACTOR 纪律与真实行为测试准则。
  - `receiving-code-review`：按六步技术核验闭环处置审查意见，确认缺陷再修复、误报附证据驳回（`falsified`）。
- 支持在 Skills 设置中单独配置各内置 Skill 的触发模式（自动匹配 / 仅手动 / 停用）。

### Token 用量汇总、推理回放与请求失败分类重试

- 新增 `providerTokenUsage`，按回合实时追踪与展示模型输入、输出及缓存命中 Token 统计，并在持久化检查点中保留回执汇总。
- 新增 `providerRequestFailure` 与 `planProviderFailure`，统一区分终端配额/请求拒绝（`provider_request_rejected`）与可恢复瞬时故障（`provider_request_transient`，支持 `Retry-After` 与指数退避重连）。
- 新增 `openAiChatReplay` 与 `providerChatHistory`，完善多协议云端模型的思考内容回放兼容性与工具调用 ID 映射隔离。

### Runtime v2 调度、取消屏障与 Unity 验收增强

- 新增 `executionContractScheduling`、`reducerCommandReceipts` 与 `executionCancellation`，精细化推进直接执行阶段契约验证槽位、精确所有者取消投影等待以及有界命令回执存储。
- 完善 Unity Play Mode 契约校验与 Game View 捕获端到端测试，并补充重启验收测试夹具与相关节点回归测试。

## 下载

请选择对应系统的安装包，也可访问[公开 Releases 页面](https://github.com/MSTUDIOHUB/MAIN-Releases/releases)查看全部资产。

| 系统 | 下载文件 |
| --- | --- |
| macOS Apple Silicon（M 系列） | [MAIN_2.4.4_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/download/v2.4.4/MAIN_2.4.4_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_2.4.4_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/download/v2.4.4/MAIN_2.4.4_windows_x64.zip) |

macOS 用户解压后，将 `MAIN.app` 放入 Applications。未使用 Apple Developer ID 签名与公证的 macOS 构建，首次打开如被系统拦截，可在“系统设置 → 隐私与安全性”中使用“仍要打开”。Windows 首次运行可能出现 SmartScreen 提示。

`latest.json`、`*_updater_*` 与 `.sig` 用于应用内更新及完整性校验，手动安装只需下载上表中的 zip。Updater 签名与 Apple / Windows 的开发者身份签名用途不同。

## 源码与反馈

- [公开源码与构建说明](https://github.com/MSTUDIOHUB/MAIN)
- [最新版本下载页](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/latest)
- [提交问题](https://github.com/MSTUDIOHUB/MAIN/issues)

本说明归档 2.4.4 的发布内容；后续运行时契约以源码仓库中的现行架构文档为准。
