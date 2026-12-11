# MAIN 2.6.1 发布说明

MAIN 2.6.1 改进了长任务的执行稳定性、计划批准后的实时进度，以及 Unity 官方 MCP 的连接诊断与 C# 验收。模型批量读取大型文件时，MAIN 会按下一次模型请求的可用空间分批处理。执行中断后，已保存的改动和未完成的验证会在结论中分别说明。

## 大型项目与长任务

- **按可用上下文分批读取。** 当模型同时请求多次文件读取或搜索时，MAIN 会先为下一次模型请求保留目标、必要证据和工具结果所需的空间。单次装不下时，本批先执行能够容纳的读取，其余读取可在后续轮次继续提出。较大的文件按范围读取，保留后续定位所需的信息。
- **限制过长的命令输出。** 给模型的命令输出按可用空间裁切。上下文小到无法容纳最小工具结果时，任务会按上下文容量不足处理，便于和模型连接故障区分。恢复被中断的任务时，也会沿用已记录的读取范围。
- **改善中断后的任务结论。** 当执行记录达到容量上限或任务状态写入失败时，MAIN 会尝试恢复已保存的结论，或为对应任务保存可恢复的结论。停止和恢复交错时，同一回合只应显示一条最终回复。若恢复失败，MAIN 会报告错误；已写入文件的改动仍保留在项目中。

## Plan 批准后的进度

- **优先显示当前执行活动。** 批准计划后，对话中的状态胶囊优先显示等待模型、正在读取的文件或当前验证等信息。计划阶段已经显示过的模型反馈仍可在活动历史中查看。遇到需要确认、选择或授权的操作时，状态胶囊仍会优先提示该操作。

## Unity 官方 MCP 与 C# 验收

- **连接失败时显示具体原因。** 在 MCP 设置中扫描 Unity 6 项目时，MAIN 会区分找不到对应 Editor、Editor 正在启动或加载、项目缺少 Unity Pipeline 包，以及 Pipeline 服务不可访问。确认缺少包时，界面会显示带所选项目路径的 `unity pipeline install` 命令，可在终端执行，等 Unity 导入和编译完成后重新扫描。服务不可访问时，可以在 Unity 的「Project Settings → Pipeline → Editor」检查。
- **在启动期间等待对应的 Editor。** 对符合条件的 Unity 6 C# 检查，如果对应项目的 Editor 正在启动，MAIN 会在当前检查的时间范围内等待它就绪。检查仍可取消。编译失败与未获得编译结果分别报告。
- **按当前源码判断验收结果。** 在适用的任务中，如果常规编译检查未能通过，随后针对同一项目和当前改动文件版本执行且通过的 Unity 验证可用于确认 C# 检查结果。任务已保存改动但仍缺少编译结果时，结论会注明尚未验证。如果任务明确要求等待 Editor，或另有必做验证，MAIN 会保留相应等待或待验证状态。

## 升级与下载

已安装 MAIN 的用户可在「系统设置 → 关于」检查更新。也可以下载对应平台的 ZIP 手动安装。macOS 用户解压后将 `MAIN.app` 放入「应用程序」。Windows 用户请解压整个 ZIP 后，从解压目录启动 MAIN。[安装与更新指南](https://github.com/MSTUDIOHUB/MAIN/blob/v2.6.1/docs/main-manual/install-and-update.md)

| 系统 | 下载文件 |
| --- | --- |
| macOS Apple Silicon（M 系列） | [MAIN_2.6.1_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v2.6.1/MAIN_2.6.1_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_2.6.1_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v2.6.1/MAIN_2.6.1_windows_x64.zip) |

[全部发布版本](https://github.com/MSTUDIOHUB/MAIN/releases) · [问题反馈](https://github.com/MSTUDIOHUB/MAIN/issues)
