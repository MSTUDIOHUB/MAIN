# MAIN 2.6.3 发布说明

MAIN 2.6.3 聚焦模型主导执行与恢复稳定性、子智能体面板重设计、Unity 离线 C# 编译校验，以及对话区和工具审批交互细节优化。

## 主要调整

- **模型主导执行与恢复优化**：简化本地与云端模型的执行引导，共享首轮决策并按需加载扩展工具；在修复与验证持续推进时保持循环不中断，按最新诊断与已保留源码窗口分配上下文预算；完善中断/取消回合的编辑重发与归档，云端配置下隐藏本地专属的网页搜索开关。
- **子智能体面板重设计与并发协同**：重设计子智能体面板，实时展示请求输出计数、工具活动与待汇合状态，长报告支持章节导航、展开阅读、已观察文件列表和回执引用，并优化子任务展示名称；本地调度按内存压力自适应并发，支持在 Execute 与已批准 Plan 中按范围委派并恢复中断的只读审查。
- **Unity 离线 C# 编译与验证改进**：支持使用本机 .NET SDK 离线编译受影响的 Unity C# 程序集，对照修改前基线比对诊断并在修复后重试失败检查；完善 Unity Editor 未打开或不可用时的命令拦截与结构化回执，在对话中准确反映验证进度。
- **对话阅读、审批卡片与工作台细节**：修复对话滚动与底部留白计算，支持调节对话宽度与拖动调整文件预览尺寸，并隔离 Canvas 回答展示；重构工具审批卡片布局与风险提示，更新 Diff 面板撤销图标与输入框聚焦边框，并将 Tailwind CSS 升级至 `4.3.5`。

## 升级与下载

已安装 MAIN 的用户可在「系统设置 → 关于」检查更新。手动安装时，macOS 用户解压后将 `MAIN.app` 放入「应用程序」；Windows 用户请解压整个 ZIP 后从解压目录启动 MAIN。[安装与更新指南](https://github.com/MSTUDIOHUB/MAIN/blob/v2.6.3/docs/main-manual/install-and-update.md)

| 系统 | 下载文件 |
| --- | --- |
| macOS Apple Silicon（M 系列） | [MAIN_2.6.3_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v2.6.3/MAIN_2.6.3_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_2.6.3_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v2.6.3/MAIN_2.6.3_windows_x64.zip) |

[全部发布版本](https://github.com/MSTUDIOHUB/MAIN/releases) · [问题反馈](https://github.com/MSTUDIOHUB/MAIN/issues)
