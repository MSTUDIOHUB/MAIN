---
title: "Git 工作流"
sidebarTitle: "Git 工作流"
description: "查看改动、预览 Diff、生成提交信息、commit、push 和创建分支。"
category: "use-main"
order: 50
status: "draft"
sourceFeature: "Sidebar Git menu、getGitStatus、getGitDiff、gitCommitAll、gitPushCurrentBranch"
---

# Git 工作流

MAIN 可以在侧边栏显示工作区 Git 状态，并提供 Diff 预览、提交信息生成、commit、push 和创建分支入口。

## 适用场景

- 审查 MAIN 刚刚产生的改动。
- 快速查看当前分支和改动文件数量。
- 生成一条可读的提交信息。
- 在完成验证后提交并推送。

## 前置条件

- 当前工作区是 Git 仓库。
- Git 已安装且当前用户有提交权限。
- 推送需要远程仓库和认证配置。

## 步骤

1. 在左侧工作区条目查看 Git 状态。
2. 打开 Git 菜单刷新状态。
3. 选择查看 Diff，确认改动是否符合预期。
4. 核对工作区中全部改动，特别是这次任务开始前就存在的修改。
5. 手动输入提交信息，或留空并点击提交以生成候选文字，审阅后再提交。
6. 确认要提交全部更改时，点击「提交」。如果只打算提交部分文件，请使用支持选择文件的 Git 工作流。
7. 需要同步远程时，单独点击「推送」。
8. 新任务开始前，可以创建新分支隔离改动。

## 结果确认

- Git 菜单显示分支、改动数、ahead/behind 等状态。
- Diff 预览可以看到文件级变更。
- 提交后刷新状态，确认改动范围和当前分支。
- push 成功后远程分支更新。

## 常见问题

**commit 前还需要自己检查吗？**  
建议检查。侧边栏提交会包含当前仓库全部可提交的更改，可能包括其他会话或你手工修改的内容。

**push 失败怎么办？**  
检查远程仓库权限、网络、分支 upstream 和认证状态。

**MAIN 会自动提交吗？**  
只有在你明确要求或点击 Git 操作时才会提交。普通代码修改不会自动 commit。

## 下一步

- 阅读 [代码工作流](coding-workflows.md)，先完成开发和验证。
- 阅读 [权限与审批](permissions-and-approval.md)，理解命令和写入审批。
- 阅读 [故障排查](troubleshooting.md)，处理 Git 或命令错误。
