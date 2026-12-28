---
title: "MAIN 概览"
sidebarTitle: "概览"
description: "了解 MAIN 是什么，以及它适合承担哪些工作。"
category: "getting-started"
order: 10
status: "draft"
sourceFeature: "MAIN 桌面应用、工作区与会话、Canvas、工具编排"
---

# MAIN 概览

MAIN 是一个桌面 AI 工作台。你可以使用本地模型或云端服务，在同一个窗口里提问、检查项目、修改代码、运行工具并核对结果。

## 从你想做的事开始

- **聊问题、整理资料**可以直接使用全局聊天。可以附上文件，或输入 `#` 选择[知识库](knowledge-base.md)中的资料。
- **理解项目、修复代码**时，请在左侧打开[工作区](first-workspace.md)，直接描述希望检查或改变的行为。任务结束后查看 Diff、验证结果和仍需处理的问题。
- 希望**先审阅方案**、确认范围和实施步骤时，使用 [`/计划`](plan-mode.md)。只想听取建议时，直接提问即可。
- **看结构、比较方案**时，可以用 `/可视化` 或 `/visualize` 加空格开头，从回答进入 [Canvas](canvas.md)，或从左上角 MAIN 标识切换到画布。可以保留当前会话继续讨论。

## 第一次使用

1. 在系统设置中连接[本地模型](local-models.md)或[云端模型](cloud-models.md)。
2. 在聊天中提问，或者打开项目后说明目标和限制。
3. 遇到需要你决定的事项时，核对问题或审批内容。结束后从最终回复和活动记录确认结果。

## 常见问题

**必须使用云端模型吗？**

不必。MAIN 支持 LM Studio、Ollama 和 OMLX。使用云端模型或外部工具时，参与请求的资料可能发送到相应服务。

**MAIN 会直接修改文件吗？**

明确要求实施后，获准的写入可能直接生效。只想检查时可明确说「只读，不修改文件」。需要先审阅实施方案时，请使用计划入口。具体操作见[权限与审批](permissions-and-approval.md)。

**需要先安装技能或外部服务吗？**

普通问答和内置文件工具可以直接使用。需要复用工作流或连接外部软件时，再添加[技能](skills-and-protocols.md)或 [MCP 服务器](mcp.md)。

## 下一步

- [快速开始](quickstart.md)
- [MAIN 工作流](main-modes.md)
- [Agent 如何工作](agent-loop.md)
