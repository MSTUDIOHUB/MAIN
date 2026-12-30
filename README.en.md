<div align="center">
  <p><a href="README.md" lang="zh-CN">简体中文</a> · <strong>English</strong></p>
  <p>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/logo-dark.webp">
      <img src="docs/images/readme/logo-light.webp" width="360" alt="MAIN Canvas">
    </picture>
  </p>
  <p><strong>An open-source, local-first AI coding workbench</strong><br>
  Edit code and run tests with a local or cloud model.</p>
  <p>
    <strong><a href="https://github.com/MSTUDIOHUB/MAIN/releases/latest">Download MAIN</a></strong> ·
    <a href="https://main.mstudiohub.com/">Website</a> ·
    <a href="https://main.mstudiohub.com/docs/">User guide (Chinese)</a>
  </p>
  <picture>
    <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="docs/images/readme/canvas-narrow-dark.webp">
    <source media="(max-width: 640px)" srcset="docs/images/readme/canvas-narrow-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/canvas-dark.webp">
    <img src="docs/images/readme/canvas-light.webp" width="100%" alt="The Twilight Valley background connects to a table of scroll speeds in MAIN Canvas. The mountains move at 0.15×, the forest at 0.45×, and the rocks at 1×.">
  </picture>
  <p>In <a href="docs/main-manual/canvas.md">Canvas</a>, connect a background image and notes about its layers to generate an editable table of parallax speeds. <a href="https://main.mstudiohub.com/#play">Try it →</a></p>
  <h3>From plan to diff</h3>
  <p>Use <a href="docs/main-manual/plan-mode.md"><code>/plan</code></a> to review the plan first, or ask MAIN directly, “Implement parallax scrolling using the speeds in the table and add tests.”</p>
  <picture>
    <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="docs/images/readme/workbench-narrow-dark.webp">
    <source media="(max-width: 640px)" srcset="docs/images/readme/workbench-narrow-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/workbench-dark.webp">
    <img src="docs/images/readme/workbench-light.webp" width="100%" alt="A TypeScript diff and a test that checks the distant ridge moves 15 pixels left when the camera moves 100 pixels right.">
  </picture>
  <p><sub>MAIN 3.0.3 · Twilight Valley sample project · Screenshots show the Chinese interface</sub></p>
</div>

- **[Local models](https://main.mstudiohub.com/#models)** — Adjust reasoning effort with a slider. The available levels depend on the model and provider.
- **[Subagents](docs/main-manual/agent-loop.md#什么时候用子智能体)** — MAIN schedules independent investigations, reviews and authorized edits as capacity allows. The parent integrates and verifies the results.
- **[Remote access](docs/REMOTE_CONTROL.md)** — Check progress and approve actions from your phone over a local network or cloud relay while MAIN runs on your computer.
- **[Unity development](docs/main-manual/canvas.md#浏览-c-框架结构)** — Follow C# calls to their source and run related EditMode tests.

## Quick start

1. [Download MAIN](https://github.com/MSTUDIOHUB/MAIN/releases/latest) for macOS (Apple Silicon) or Windows (x64). Extract the ZIP and launch MAIN.
2. Click the model name at the top to connect to [LM Studio, Ollama, or oMLX](docs/main-manual/local-models.md), or configure a [cloud model](docs/main-manual/cloud-models.md).
3. Add a project folder in the sidebar. Try asking, “Without changing any files, show me how to start this project and run its tests.”

If MAIN opens in Chinese, go to **系统设置 → 通用设置 → 显示语言**, choose **English**, and click **Done**.

MAIN stores session history on your computer. When you use a cloud model, MAIN sends the context needed for the task to your chosen provider.

### Guides in Chinese

[Installation and updates](docs/main-manual/install-and-update.md) · [Permissions and approvals](docs/main-manual/permissions-and-approval.md) · [Skills](docs/main-manual/skills-and-protocols.md) · [MCP](docs/main-manual/mcp.md) · [Knowledge base](docs/main-manual/knowledge-base.md)

<details>
<summary><strong>Run from source</strong></summary>

Install Node.js 24, stable Rust, and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform.

```bash
git clone https://github.com/MSTUDIOHUB/MAIN.git
cd MAIN
npm ci
npm run tauri dev
```

[Architecture](docs/ARCHITECTURE.md) · [Testing and replay](docs/TESTING_AND_REPLAY.md) · [Developer docs](docs/README.md)

</details>

[Contributing](CONTRIBUTING.md) · [Reporting security issues](SECURITY.md) · [Apache 2.0](LICENSE)
