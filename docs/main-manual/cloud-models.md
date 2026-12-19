---
title: "云端模型"
sidebarTitle: "云端模型"
description: "配置 OpenAI Compatible、Anthropic、Gemini 和 Responses API。"
category: "platforms-integrations"
order: 20
status: "draft"
sourceFeature: "Settings Cloud Setup、cloudProtocol、Responses API"
---

# 云端模型

MAIN 支持 OpenAI Compatible、Anthropic、Gemini 和 Responses API。请按服务实际支持的上下文、工具协议和数据使用要求选择模型。

![云端接口配置页：新增服务器后填写协议、Endpoint、API Key 和模型。](assets/screenshots/cloud-models-settings.png)

## 适用场景

- 复杂开发、研究或长文档任务。
- 使用聚合网关或公司模型服务。
- 给本地模型准备备用方案。

## 前置条件

- 准备 API Key。
- 知道服务 Endpoint、协议和模型名。
- 网络可以访问对应服务。

## 步骤

1. 打开系统设置。
2. 进入云端接口配置。
3. 点击新增服务器。
4. 选择协议，填写 Endpoint、API Key 和模型名。
5. 测试连接。
6. 设为当前模型并保存。

## 结果确认

- 服务器列表出现新配置。
- 连接测试成功。
- 顶部模型状态切换到云端模型。

## 常见问题

**聚合网关选哪个协议？**  
根据网关实际提供的接口选择。只有兼容相应 API 的网关才能使用该协议。

**Responses API 什么时候用？**  
服务明确支持 OpenAI Responses API 时再用。

**为什么切换云端模型后看不到网络搜索按钮？**

输入框的网络搜索按钮仅在使用本地模型时显示。云端模型能收到你的请求，不代表它已检索网页。需要核实资料时，可查看本轮工具记录和引用的来源。

**API Key 会写进文档吗？**  
请在设置页填写密钥，避免将密钥粘贴到聊天、项目文档、截图或日志分享中。使用云端模型时，参与本次请求的内容会发送给所选服务。

## 下一步

- 阅读 [本地模型](local-models.md)，准备备用模型。
- 阅读 [工具参考](tools-reference.md)，理解工具协议。
- 阅读 [故障排查](troubleshooting.md)，处理连接失败。
