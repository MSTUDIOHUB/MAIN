# MAIN 2.4.5 发布说明

本次构建日期：2026-11-30

版本跨度：2.4.4 → 2.4.5

MAIN 2.4.5 新增原生多语言源码导航与按符号精准读取能力，完善 Provider 上下文与缓存命中审计、强化 Runtime v2 子智能体源码审查委派及证据契约，并优化对话区的 Markdown 行内代码排版细节。

## 主要更新

### 原生源码导航与跨语言符号定位升级

- 新增原生源码导航与 Markdown 结构解析模块（`source_navigation.rs`、`sourceNavigation.ts` 与 `read_source_navigation` IPC），并在 Rust 解析引擎中引入 `tree-sitter-c`、`tree-sitter-cpp`、`tree-sitter-gdscript` 与 `pulldown-cmark`，扩展 `code_ast.rs` 对 C/C++、GDScript 与 Markdown 的语法解析与符号提取能力。
- 升级 `read_file` 工具契约：支持按 `symbol` 精准读取限定符号或 Markdown 标题区间、使用 `expected_version` 校验同一版本续读、通过 `view: "source"` 强制从正文开头分页；工作区内超过 800 行且具备可用结构的无范围读取可优先返回符号导航目录。
- 升级 `repo_map_search`、`get_file_outline` 与目录树索引交互：结合 `readSourceNavigation` 对高排名候选进行实时精确行号与 `contentVersion` 刷新，并补充编辑距离候选匹配，降低大文件定位与行号漂移开销。

### Provider 上下文与缓存断层审计

- 新增 `providerContextAudit`（并在 `streaming.ts` 及 Runtime v2 Provider 调度链路接入）与本地日志审计脚本 `scripts/provider-context-audit.mjs`，按请求回合追踪 Prompt 前缀变化归因（模型、端点、协议、工具顺序/Schema、上下文压缩、系统上下文、消息历史及请求选项）与缓存命中率骤降节点。
- 同步强化 `scripts/analyze-agent-runtime-log.mjs` 诊断能力与节点回归测试，方便定位长对话中的上下文膨胀与缓存失效问题。

### Runtime v2 源码审查委派与内核不变量强化

- 升级 `proactiveSubagents` 与 `collaborationDecision` 的可选并行协作提案：引入 `RuntimeV2DelegationSourceTarget` 与 `spawn_subagent` 的 `parent_paths` 边界声明，严格校验父子工作区相对路径互不重叠及版本化证据匹配，同时兼容旧待处理提案恢复。
- 明确源码导航与正文读取在内核不变量中的边界（`docs/RUNTIME_KERNEL_INVARIANTS.md`）：导航目录、符号候选和目录骨架不充当源码覆盖、委派源码证据或写入授权，确保调度与执行隔离准确可靠。

### 对话行内代码排版与交互细节优化

- 优化 `ChatArea`、`MarkdownRenderer` 与全局样式表中的行内代码呈现（`.markdown-inline-code` / `.chat-inline-code`），统一转录区行内代码的字号、边距、配色及任意位置换行表现，并移除标题内嵌代码的冗余底色框和状态图标不必要的悬停缩放。

## 下载

请选择对应系统的安装包，也可访问[公开 Releases 页面](https://github.com/MSTUDIOHUB/MAIN-Releases/releases)查看全部资产。

| 系统 | 下载文件 |
| --- | --- |
| macOS Apple Silicon（M 系列） | [MAIN_2.4.5_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/download/v2.4.5/MAIN_2.4.5_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_2.4.5_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/download/v2.4.5/MAIN_2.4.5_windows_x64.zip) |

macOS 用户解压后，将 `MAIN.app` 放入 Applications。未使用 Apple Developer ID 签名与公证的 macOS 构建，首次打开如被系统拦截，可在“系统设置 → 隐私与安全性”中使用“仍要打开”。Windows 首次运行可能出现 SmartScreen 提示。

`latest.json`、`*_updater_*` 与 `.sig` 用于应用内更新及完整性校验，手动安装只需下载上表中的 zip。Updater 签名与 Apple / Windows 的开发者身份签名用途不同。

## 源码与反馈

- [公开源码与构建说明](https://github.com/MSTUDIOHUB/MAIN)
- [最新版本下载页](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/latest)
- [提交问题](https://github.com/MSTUDIOHUB/MAIN/issues)

本说明归档 2.4.5 的发布内容；后续运行时契约以源码仓库中的现行架构文档为准。
