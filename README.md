<div align="center">
  <p><strong>简体中文</strong> · <a href="README.en.md" lang="en">English</a></p>
  <p>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/logo-dark.webp">
      <img src="docs/images/readme/logo-light.webp" width="360" alt="MAIN Canvas">
    </picture>
  </p>
  <p><strong>开源、本地优先的 AI 编码工作台</strong><br>
  用本地或云端模型改代码、跑测试。</p>
  <p>
    <strong><a href="https://github.com/MSTUDIOHUB/MAIN/releases/latest">下载 MAIN</a></strong>　·　
    <a href="https://main.mstudiohub.com/">官网</a>　·　
    <a href="https://main.mstudiohub.com/docs/">用户手册</a>
  </p>
  <picture>
    <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="docs/images/readme/canvas-narrow-dark.webp">
    <source media="(max-width: 640px)" srcset="docs/images/readme/canvas-narrow-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/canvas-dark.webp">
    <img src="docs/images/readme/canvas-light.webp" width="100%" alt="MAIN Canvas 中的暮色山谷背景图和分层说明连接到视差参数表">
  </picture>
  <p>在 <a href="docs/main-manual/canvas.md">Canvas</a> 里连接背景图和分层说明，生成可编辑的视差参数表。<a href="https://main.mstudiohub.com/#play">动手试试 →</a></p>
  <p>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/plan-dark.webp">
      <img src="docs/images/readme/plan-light.webp" width="242" alt="从 Plan 到 Diff">
    </picture>
  </p>
  <p>用 <a href="docs/main-manual/plan-mode.md"><code>/计划</code></a> 先看方案，或直接说「按表里的倍率实现视差滚动，补上测试」。</p>
  <picture>
    <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="docs/images/readme/workbench-narrow-dark.webp">
    <source media="(max-width: 640px)" srcset="docs/images/readme/workbench-narrow-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/workbench-dark.webp">
    <img src="docs/images/readme/workbench-light.webp" width="100%" alt="代码对比和测试用例。镜头移动 100 像素时，远山按 0.15 倍速反向移动 15 像素">
  </picture>
  <p><sub>MAIN 3.0.3 · 「暮色山谷」示例项目</sub></p>
</div>

- **[本地模型](https://main.mstudiohub.com/#models)**　用滑块调节思考深度，可选档位随模型和服务而变。
- **[子智能体](docs/main-manual/agent-loop.md#什么时候用子智能体)**　MAIN 按任务依赖和可用名额自动分派独立调查、审查和获准的修改，由主会话整合与验证。
- **[手机远控](docs/REMOTE_CONTROL.md)**　电脑继续跑任务，手机通过局域网或云中继查看进度、处理审批。
- **[Unity 开发](docs/main-manual/canvas.md#浏览-c-框架结构)**　沿着 C# 调用关系找到源码，运行关联的 EditMode 测试。

## 快速开始

1. [下载](https://github.com/MSTUDIOHUB/MAIN/releases/latest) macOS（Apple Silicon）或 Windows（x64）压缩包，解压后启动 MAIN。
2. 点击顶部模型名称，连接 [LM Studio、Ollama 或 oMLX](docs/main-manual/local-models.md)，也可以配置[云端模型](docs/main-manual/cloud-models.md)。
3. 在左侧添加项目文件夹，试着问「只读检查这个项目，告诉我怎么启动、怎么跑测试」。

会话记录保存在本机。使用云端模型时，MAIN 会把任务所需的上下文发给所选服务。

[安装指南](docs/main-manual/install-and-update.md) · [权限与审批](docs/main-manual/permissions-and-approval.md) · [Skills](docs/main-manual/skills-and-protocols.md) · [MCP](docs/main-manual/mcp.md) · [知识库](docs/main-manual/knowledge-base.md)

<details>
<summary><strong>从源码运行</strong></summary>

准备 Node.js 24、Rust stable 和 [Tauri 2 前置依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
git clone https://github.com/MSTUDIOHUB/MAIN.git
cd MAIN
npm ci
npm run tauri dev
```

[架构](docs/ARCHITECTURE.md) · [测试与回放](docs/TESTING_AND_REPLAY.md) · [开发文档](docs/README.md)

</details>

[参与贡献](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [Apache 2.0](LICENSE)
