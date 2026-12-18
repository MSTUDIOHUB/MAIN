# 为 MAIN 做贡献

MAIN 希望用户能在本机选择合适的模型，说明目标后就能获得有依据的回答或可验证的改动。欢迎贡献缺陷修复、模型适配、工具、测试、文档、无障碍和性能改进。

[维护说明](AGENT.md) · [按问题定位代码和用例](docs/README.md) · [行为准则](CODE_OF_CONDUCT.md) · [私密报告安全问题](SECURITY.md)

## 选择改动范围

先搜索已有 Issue 和 PR。小修复可以直接提交 PR。较大功能或架构调整可先在 Issue 里讨论用户价值、取舍和边界。一次变更聚焦同一问题，保留无关工作。

以“答复写完却反复分析”为例，先核对用户是否只要求建议，再看最后一次模型请求、实际回执和最终投影。如果只是可选的画布或清单没有生成，检查哪一层错误地把它变成了完成条件。若用户明确要求跑测试，而失败记录仍未解决，应该保留继续修复的能力。两种情况都可以用回归用例保护。

- 修正在生产路径上做出错误决定的模块。模型适配层处理协议差异，TypeScript 运行时处理任务决策，已接入的本机工具由 Rust 检查操作边界，界面按事件展示结果。
- 先尝试删除多余的限制或重复状态，再考虑新策略。避免用测试项目名、模型名、提示语和固定轮次决定任务是否完成。
- 对授权、当前文件版本、破坏性操作、外部访问、取消恢复和真实验收保持严格校验。详见[架构](docs/ARCHITECTURE.md)与[受信任执行](docs/TRUSTED_EXECUTION.md)。

## 从源码运行

本地开发可用 Node.js 24。桌面端还需要 Rust stable 和平台对应的 [Tauri 2 前置依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
git clone https://github.com/MSTUDIOHUB/MAIN.git
cd MAIN
npm ci
npm run tauri dev
```

## 按影响选择验证

尽量用能区分修复前后行为的测试。修改限制时，覆盖一条应当放行的正常路径和一条仍须拦截的路径。若预期行为发生变化，在 PR 中说明依据，保留原用例能发现的问题。

| 变更 | 可以先验证 | 何时扩大验证 |
| --- | --- | --- |
| 说明、手册、示例 | 核对链接、命令、菜单和生产入口，运行 `git diff --check` | 调整手册导航或打包资源时，检查对应索引、加载与显示 |
| TypeScript 与运行时 | 例如 `node --test tests/node/runtime-v2-direct-progress.test.mjs` | 影响共享逻辑时运行相关集成测试，必要时跑完整 Node 回归 |
| Provider 和工具 | 覆盖受影响的本地或云端协议、流式响应、参数与失败回执 | 涉及真实模型质量、并发或缓存时，按声明做真实对照 |
| Rust 与桌面能力 | `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib` 可加测试名过滤 | 跨 IPC、原生权限或安装包的问题要复核对应环境 |
| UI | 例如 `npm run test:e2e -- tests/e2e/capsule-live-activity.spec.ts` | 核对受影响的亮色、暗色和纯黑主题，以及相关焦点、禁用、悬停和终态 |

Playwright 需要 Chromium，可用 `npx playwright install chromium` 安装。[CI](.github/workflows/ci.yml) 运行 `npm run lint`、`npm run build` 和 `npm run test:workflow-assets`。本地排查可按问题缩小范围。模拟回执、真实工具和真实模型能说明的结果不同，详见[测试与回放](docs/TESTING_AND_REPLAY.md)。

## 交付与审阅

说明问题、解决方式和范围，列出实际运行的命令、结果及未覆盖的风险。界面变化可附脱敏截图或可复现步骤。用户操作发生变化时更新[用户手册](docs/main-manual/overview.md)，运行边界变化时更新对应专题，避免重复维护相同规则。

使用 AI 辅助时，提交者仍需理解和审阅改动，核实测试、许可与敏感信息。勿提交密钥、令牌、个人会话、用户数据、签名材料、本机私有路径或构建产物。安全漏洞请按 [SECURITY.md](SECURITY.md) 私密报告。

提交贡献即表示你同意按照项目的 [Apache-2.0 许可证](LICENSE) 提供该贡献。
