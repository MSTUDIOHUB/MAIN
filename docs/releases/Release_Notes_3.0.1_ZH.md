# MAIN 3.0.1 发布说明

MAIN 3.0.1 聚焦于 Runtime v3 的执行稳定性、自验证闭环、知识库多格式解析与检索升级，以及 macOS 内存预算和本地 oMLX 缓存控制优化。

**从 3.0.0 升级**　启动时 MAIN 会按上次检查时间自动检查更新。也可以直接打开「系统设置 → 关于 → 检查更新」，确认后安装。新版沿用原来的本地设置和会话，建议先保存当前工作并备份重要数据。

## 执行引擎与稳定性（Runtime v3）

- **长命令与受管后台任务。** `execute_tool` 的 `timeout_ms` 上限提升至 600 秒。新增 `run_command(background=true)` 与动态 `wait_command_job`，支持按 `job_id` 折叠轮询快照，并在任务取消或结束时自动清理同轮后台进程。
- **结算、恢复与权限修复。** 修复验证后结算死锁，正确区分可恢复的预检/隔离探针拒绝与显式授权拒绝；优化阻塞提示文案与只读调查阶段的写入范围约束。同时修复 `run_isolated_test` 诊断与重试分类、修改后校验回执、上下文压缩后同轮新建文件的删除租约回退，以及受信任 Shell 校验（子目录内安全相对 `..`、`-o/--output /dev/null` 豁免、`--flag=value` 与 `ENAMETOOLONG` 处理）。
- **胶囊进度播报与执行细节。** 新增事件驱动的里程碑/阶段进度播报并增强中间播报去重。优化工具表面（provider tool surface）、模型通道热启动准入、检查点/前缀处理与会话修订持久化，并对齐仓库指导文档与 Runtime v3 结构。

## 自验证闭环与视觉反馈

- **受管临时本地服务器。** 内置临时本地服务托管能力，配合 `browser_evaluate` 与 `computer_use` 自动拉起并验收本地页面或应用。
- **验证截图视觉反馈与兼容回退。** 支持将验证截图作为视觉反馈提供给下一轮模型请求（可与 Unity Game View 共同附带，且不写入检查点）。当模型端点不支持图像输入时自动回退为结构化 DOM、几何与无障碍断言，并提供验证阻塞时的回退引导。

## 知识库全面升级

- **Rust 原生多格式文档解析。** 原生支持 EPUB 2/3（含目录/标题解析与 DRM 保护拦截）、DOCX、PPTX、XLSX、CSV/TSV、Markdown、HTML 及代码/文本，内置自动编码识别与乱码质量检测。
- **PDF 与在线文档增强。** macOS 使用原生 PDFKit 搭配 Vision OCR 兜底，并加固延迟导入的多引擎 Python 兜底；修复二进制 PDF/EPUB URL 导入。
- **混合检索与单源管理。** 新增持久化源/索引修订缓存、停用词过滤的两阶段 BM25 与可选 RRF 混合检索，以及大纲导航（`chunk_id="outline"`）。知识库界面支持单源删除、预览、重建索引与文件夹批量导入。

## macOS 内存预算与本地 oMLX 缓存控制

- **修复 macOS 可用内存误判与小窗口预算崩塌。** macOS 可用内存改用 `host_statistics64`（`free + inactive`），避免压缩内存导致可用内存被误判归零。为低于 `16384` 的上下文窗口按比例缩放默认输出预算，新增 `runtime_memory_budget_insufficient` 分类、原子硬停止恢复、遥测日志与中文提示。
- **oMLX SSD 缓存控制。** 本地模型输入框新增 SSD 磁盘缓存用量展示与确认清理操作，并限制代理请求超时。

## 下载

| 平台 | 安装包 |
| --- | --- |
| macOS Apple Silicon | [MAIN_3.0.1_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v3.0.1/MAIN_3.0.1_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_3.0.1_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v3.0.1/MAIN_3.0.1_windows_x64.zip) |

macOS 应用使用本地临时签名，未经 Apple 公证。Windows 安装包由 GitHub Actions Windows 环境原生构建，未经 Authenticode 商业代码签名。

[最新正式版](https://github.com/MSTUDIOHUB/MAIN/releases/latest) · [全部发布版本](https://github.com/MSTUDIOHUB/MAIN/releases) · [问题反馈](https://github.com/MSTUDIOHUB/MAIN/issues)
