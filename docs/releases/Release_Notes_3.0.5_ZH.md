# MAIN 3.0.5 发布说明

这次更新让你更方便地选择项目文件和技能、整理会话，并核对任务实际生成的文件。使用本机 oMLX 时，还可以单独为支持出图的技能选择图片模型。

## 在输入框里选文件和技能

在项目会话中输入 `@`，或点「＋ → 引用项目文件」，选择这次需要查看的文件。要附上项目外的资料，可以点「添加附件」。

在电脑或已配对的手机上，输入 `$` 或点「＋ → 选择技能」，即可搜索技能。同名技能可以按来源和技能包区分。发送前点标签上的 × 即可移除。

## 按需启用技能

- **分别设置包内技能**　在「技能 → 已添加」中展开技能包，可以把常用技能设为自动匹配，把需要手动选择的技能设为仅手动调用，也可以单独停用某一项。更新技能包时，路径未变的技能会保留设置，并遵守新版作者的调用限制。
- **安装 Unity 官方 Skills**　在「系统设置 → Unity 集成」中可直接安装到全局技能库，无需先打开 Unity 工程。也可以在技能中心从公开 GitHub 仓库或 ZIP 导入技能包。
- **选择本地图片模型**　在「系统设置 → 本地引擎配置」中连接本机 oMLX，再从「图片模型」选择权重目录。若显示「文件未齐」，下载完成后可重新扫描。出图需要支持该模型的技能，运行脚本仍按当前权限执行。

## 整理会话与核对结果

- **批量删除会话**　在侧栏点「多选会话」，选中要清理的记录。确认前可以核对关联的子会话和未写入的草稿。若先停止了运行中的任务，取消删除也不会让它自动继续。
- **对比验证截图**　在命令卡片中点「查看与批注」打开对应截图。同一轮有多张截图时，可以点「并排对比」，从不同命令中选择两张图查看变化。
- **核对脚本产物**　修复脚本正常退出但没有生成有效文件时仍可能报告交付成功的问题。若后续步骤删除、清空或改写了文件，MAIN 会重新核对。任务要求复核图片时，复核结果须与当前交付的文件对应。

## 长任务与中断恢复

改进会话记录的增量保存和重启恢复，减少重复执行已派发操作的风险。主会话可以先处理已经完成的子任务，再继续等待其余结果。使用本地模型时，MAIN 会根据生成速度和并发情况调整等待时间。如果允许重试时临时降低思考强度，调整只在本次运行中生效。

## 升级与下载

从 3.0.4 升级时，请先保存工作，在「系统设置 → 关于 → 检查更新」中确认安装。也可以下载下方对应平台的压缩包，或查看[最新正式版](https://github.com/MSTUDIOHUB/MAIN/releases/latest)。

| 平台 | 下载 |
| --- | --- |
| macOS Apple Silicon | [MAIN_3.0.5_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v3.0.5/MAIN_3.0.5_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_3.0.5_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v3.0.5/MAIN_3.0.5_windows_x64.zip) |

两个平台的应用内更新包均使用 Tauri 更新签名。macOS 应用使用本地临时签名，未经 Apple 公证。Windows 包在 macOS 上交叉编译，未经 Authenticode 签名，尚未在 Windows 真机验证安装、启动和升级。

[技能使用指南](https://github.com/MSTUDIOHUB/MAIN/blob/v3.0.5/docs/main-manual/skills-and-protocols.md) · [本地模型配置](https://github.com/MSTUDIOHUB/MAIN/blob/v3.0.5/docs/main-manual/local-models.md) · [完整变更](https://github.com/MSTUDIOHUB/MAIN/compare/v3.0.4...v3.0.5) · [问题反馈](https://github.com/MSTUDIOHUB/MAIN/issues)
