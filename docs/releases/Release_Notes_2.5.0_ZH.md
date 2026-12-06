# MAIN 2.5.0 发布说明

2026-12-06 构建 · 2.4.7 → 2.5.0

MAIN 2.5.0 补齐云端模型前缀缓存闭环以进一步降低云端 Token 消耗，将桌面打包的浏览器运行时切换为按需模式大幅缩减安装包体积，并移除已退役的 v1 死代码、统一流式传输管线，在保持全部现有功能与 Runtime v2 执行逻辑标准不变的前提下精简前端与测试代码库。

## 主要更新

### 云端模型前缀缓存与 Token 节省闭环

- **跨协议动态提示原位投影**：针对将 `system` 提升到顶层的云端协议（Anthropic、OpenAI Responses API、Gemini），将运行时后置动态系统提示（`main_runtime_v2`）原位投影为稳定 `user` 注记，避免逐步修改顶层 `system` 破坏服务端前缀缓存。
- **Anthropic 显式 Prompt Caching 与自动降级**：为 Anthropic 请求自动添加 `cache_control: { type: "ephemeral" }` 缓存断点（上限 4 个断点，覆盖末尾工具定义、静态系统提示与稳定历史消息）；当第三方兼容代理返回 HTTP 400/422 拒绝 `cache_control` 时，在产生输出前自动去掉该字段重试。
- **云端工具稳定顺序与外部 MCP 延迟暴露**：云端配置在 `source_only_frontier` 场景下保持 `tools` 数组规范顺序不变，避免工具重排击穿前缀缓存；当 `tool_search` 可用时，将未命中当前回合的外部 MCP 工具继续延迟在 `tool_search` 之后，避免空闲工具描述污染每步提示。

### 桌面安装包瘦身

- **按需浏览器运行时（`mode: "on_demand"`）**：默认打包仅随附轻量 `playwright-core` 与运行时清单（压缩后约 2.4 MB，替代原约 127–148 MB 的内嵌 Node + Chromium Headless Shell），运行时优先复用本机缓存或系统已安装的 Chrome / Edge / Chromium / Brave，必要时首次按需下载 Headless Shell；同时保留 `MAIN_BUNDLE_BROWSER_RUNTIME=1` 离线全量打包开关与缺失模块时的 fail-closed 安全约束。
- **移除未使用的 `tiktoken-rs` 依赖**：清理零调用的 `count_tokens` IPC 与 `tiktoken-rs` crate，减少原生二进制体积与编译开销。
- **解耦 E2E 测试夹具**：将 `e2e.ts` 及其专用辅助模块从 `src/lib/` 迁出至 `tests/e2e/harness/`，仅在开发模式按需加载，不再打入生产构建产物。

### 代码精简与流式传输管线统一

- **清理已退役的 v1 死代码**：基于 TypeScript AST 固定点可达性分析，移除 30 个已退役且零生产调用的 v1 模块与上万行死声明、34 个零调用 Store 方法与 13 个未使用的 IPC 封装，在零功能缩减前提下将 `src/` 生产代码精简约 19%（净删超 44,000 行生产源码）。
- **统一流式传输层**：将 `streaming.ts` 中 `streamViaRustProxy` 与 `streamChatCompletionAttempt` 重复的请求构造、Gemini 非流式请求与 SSE/NDJSON 解码及防失控守卫收敛为单一共享管线，消除双份维护漂移风险。

## 下载

请选择对应系统的安装包，也可在公开发布页查看全部文件。[公开 Releases 页面](https://github.com/MSTUDIOHUB/MAIN-Releases/releases)

| 系统 | 下载文件 |
| --- | --- |
| macOS Apple Silicon（M 系列） | [MAIN_2.5.0_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/download/v2.5.0/MAIN_2.5.0_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_2.5.0_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/download/v2.5.0/MAIN_2.5.0_windows_x64.zip) |

macOS 用户解压后，将 `MAIN.app` 放入 Applications。未使用 Apple Developer ID 签名与公证的 macOS 构建，首次打开如被系统拦截，可在“系统设置 → 隐私与安全性”中使用“仍要打开”。Windows 首次运行可能出现 SmartScreen 提示。

`latest.json`、`*_updater_*` 与 `.sig` 用于应用内更新及完整性校验。手动安装使用上表中的 ZIP 文件。

## 源码与反馈

- [公开源码与构建说明](https://github.com/MSTUDIOHUB/MAIN)
- [最新版本下载页](https://github.com/MSTUDIOHUB/MAIN-Releases/releases/latest)
- [提交问题](https://github.com/MSTUDIOHUB/MAIN/issues)
