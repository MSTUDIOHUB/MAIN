# MAIN 2.4.6 发布说明

本次构建日期：2026-12-04

版本跨度：2.4.5 → 2.4.6

MAIN 2.4.6 新增对话区轮次任务进度卡片与六边形状态展示、引入 oMLX 出站前缀缓存兼容性探测与请求预算装配机制、升级 Runtime v2 执行契约回执与终态验收判定，并强化变更纠偏与跨轮次源码结转可靠性。

## 主要更新

### 对话任务进度卡片与六边形状态展示

- 新增 `TurnTaskProgressCard`、`StudioHexCheckbox`、`compactMarkdown` 与 `turnTaskProgressModel`，并在 `ChatArea` 与 `JobListCard` 中统一采用六边形状态指示器与可折叠的任务清单卡片；任务完成后在结论上方仍保留可折叠的进度概览。
- 新增 Runtime v2 轮次任务推导与回执模块（`turnTasks.ts`）并注册只读内置工具 `update_tasks`，支持实时追踪任务执行、完成、阻塞与验证状态。

### oMLX 缓存兼容性探测与请求预算装配

- 新增 `omlxOutboundCacheCompatibility` 并在 `streaming.ts` 与 Runtime v2 请求链路接入：自动探测 oMLX 服务端对非首部动态系统提示的前缀缓存兼容性，按需投影出站消息以减少缓存失效。
- 新增 `executionProviderRequestContext`（`createRuntimeV2ExecuteRequestAssembler`），升级 `runtimeContextBudget` 与 `executionProviderDecisionView`，在每次执行及恢复请求发送前统一核算工具 Schema、动态指令与优先级消息分组的输入预算。

### Runtime v2 执行契约回执、终态验收与纠偏恢复强化

- 升级 `executionContract`（引入 `runtime-v2-execution-contract-receipt.v2` 回执格式、扩展契约条目与验证命令长度上限并兼容旧上限回放）与 `terminalFacts`（将直接执行契约覆盖率、缺失目标与未执行验证原因纳入终态验收结论）。
- 强化 `correctiveMutationPolicy`（新增去缩进对齐定位与缩进差异提示）、`executionProviderFeedback`（重复批次判定、延迟回执与备选恢复时清理过时代码块示例）以及 `sessionSourceCarryover`（过滤非具体文件及可选工作区规则路径并探测文件当前版本）。

### 运行时日志诊断与回归测试补充

- 扩展 `scripts/analyze-agent-runtime-log.mjs`，新增执行契约覆盖率、验证比例与提交目标统计；补充六边形任务清单 E2E 测试及 oMLX 投影、契约回执回放、跨轮次缓存与重复检测等多组节点回归测试。

## 下载

请选择对应系统的安装包，也可访问[公开 Releases 页面](https://github.com/MSTUDIOHUB/MAIN-Releases/releases)查看全部资产。

| 系统 | 下载文件 |
| --- | --- |
| macOS Apple Silicon（M 系列） | [MAIN_2.4.6_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/download/v2.4.6/MAIN_2.4.6_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_2.4.6_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/download/v2.4.6/MAIN_2.4.6_windows_x64.zip) |

macOS 用户解压后，将 `MAIN.app` 放入 Applications。未使用 Apple Developer ID 签名与公证的 macOS 构建，首次打开如被系统拦截，可在“系统设置 → 隐私与安全性”中使用“仍要打开”。Windows 首次运行可能出现 SmartScreen 提示。

`latest.json`、`*_updater_*` 与 `.sig` 用于应用内更新及完整性校验，手动安装只需下载上表中的 zip。Updater 签名与 Apple / Windows 的开发者身份签名用途不同。

## 源码与反馈

- [公开源码与构建说明](https://github.com/MSTUDIOHUB/MAIN)
- [最新版本下载页](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/latest)
- [提交问题](https://github.com/MSTUDIOHUB/MAIN/issues)

本说明归档 2.4.6 的发布内容；后续运行时契约以源码仓库中的现行架构文档为准。
