# MAIN 2.6.5 发布说明

MAIN 2.6.5 新增远程控制（Cloudflare 中继与移动端 PWA），重构设置、外观与引擎手册面板，拆分 Unity 集成设置并改进离线 C# 校验提示，同时增强上下文预算刷新与会话恢复稳定性。

## 主要调整

- **远程控制（Remote Control）**：新增桌面端远程控制宿主与设置面板（Rust 中继、Git、终端、探针与托盘支持）、Cloudflare 中继服务（`cloud-gateway/remote-relay`）以及移动端 PWA 客户端（`remote-web`）；解耦远程胶囊与任务进度投影逻辑，保持库层独立于应用状态存储。
- **设置、外观与引擎手册面板重构**：重新设计设置与外观主题面板，新增独立引擎手册面板（`EngineManualPanel`），并改进 Git 提交信息生成与 Diff 展示。
- **Unity 设置拆分与离线 C# 校验优化**：独立拆分 Unity 集成设置并默认启用 CLI 发现，将官方 MCP 改为可选，支持按任务与工作区相关性排序可用 Skill 摘要（保留手动调用设置）；增强隔离测试运行器与离线 C# 诊断，离线校验不再混入无关的 Editor 连接警告，明确区分已跳过检查与静态编译证据。
- **上下文预算与执行恢复改进**：新增上下文预算刷新、文件窗口覆盖校验、文档回读与保留交接恢复（retained handoff recovery），进一步提升长任务执行与恢复的可靠性。

## 升级与下载

已安装 MAIN 的用户可在「系统设置 → 关于」检查更新。手动安装时，macOS 用户解压后将 `MAIN.app` 放入「应用程序」；Windows 用户请解压整个 ZIP 后从解压目录启动 MAIN。[安装与更新指南](https://github.com/MSTUDIOHUB/MAIN/blob/v2.6.5/docs/main-manual/install-and-update.md)

| 系统 | 下载文件 |
| --- | --- |
| macOS Apple Silicon（M 系列） | [MAIN_2.6.5_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v2.6.5/MAIN_2.6.5_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_2.6.5_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v2.6.5/MAIN_2.6.5_windows_x64.zip) |

[全部发布版本](https://github.com/MSTUDIOHUB/MAIN/releases) · [问题反馈](https://github.com/MSTUDIOHUB/MAIN/issues)
