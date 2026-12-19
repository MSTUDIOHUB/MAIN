# MAIN 2.6.4 发布说明

MAIN 2.6.4 新增对话轮次分叉、侧边栏会话重命名与结论复制能力，自动刷新工作区 Git 状态，统一文件与 Diff 面板视觉风格，并进一步完善执行验证判定。

## 主要调整

- **会话分叉、重命名与结论复制**：支持从已完成轮次「从此处分叉」创建新会话，在顶部展示「分叉自」来源提示并支持跳回原会话；已完成轮次提供一键「复制结论」，侧边栏支持通过菜单重命名会话。
- **侧边栏 Git 状态自动刷新与空仓库兼容**：侧边栏根据工作区改动与任务状态自动防抖刷新 Git 状态，并兼容尚未提交首个 commit 的新仓库分支识别（`No commits yet on` / `Initial commit on`）。
- **文件、Diff 与工作区面板统一**：统一文件预览面板、右侧 Diff 面板与工作区文件树的标题栏、路径展示与关闭/缩放交互，与主工作台风格保持一致。
- **执行证据与验证结案优化**：补充可执行语言、Unity 资源与项目清单的验证判定规则，完善可恢复 Shell 预检拒绝、待验证阻塞说明及命令执行后的文件版本与 Git 状态同步，并拆分精简 Runtime v2 内核模块。

## 升级与下载

已安装 MAIN 的用户可在「系统设置 → 关于」检查更新。手动安装时，macOS 用户解压后将 `MAIN.app` 放入「应用程序」；Windows 用户请解压整个 ZIP 后从解压目录启动 MAIN。[安装与更新指南](https://github.com/MSTUDIOHUB/MAIN/blob/v2.6.4/docs/main-manual/install-and-update.md)

| 系统 | 下载文件 |
| --- | --- |
| macOS Apple Silicon（M 系列） | [MAIN_2.6.4_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v2.6.4/MAIN_2.6.4_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_2.6.4_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v2.6.4/MAIN_2.6.4_windows_x64.zip) |

[全部发布版本](https://github.com/MSTUDIOHUB/MAIN/releases) · [问题反馈](https://github.com/MSTUDIOHUB/MAIN/issues)
