# MAIN 桌面打包与公开发布指南

> 状态：现行规范
> 事实源：`package.json`、`scripts/release-desktop.mjs`、`scripts/release-local.mjs`、`scripts/release_tools.mjs` 与 `.github/workflows/build-desktop.yml`。脚本的 `--help` 和当前 workflow 是最终执行事实；本文不能覆盖代码。

## 仓库与密钥边界

源码、安装包和更新资产集中在 [MSTUDIOHUB/MAIN](https://github.com/MSTUDIOHUB/MAIN)。安装包和签名更新资产上传至对应版本的 GitHub Release。GitHub Actions 使用加密存储的 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，发布任务通过具备 `contents: write` 权限的内置 `GITHUB_TOKEN` 上传资产。Secrets、签名私钥、证书和本地运行状态始终留在仓库内容之外。

旧版客户端通过 `MAIN-UpdateFeed` 上的 2.5.1 过渡清单取得 MAIN Releases 中的签名更新包。安装 2.5.1 后，客户端会直接查询 MAIN Releases。

Apple Developer 与 Windows Authenticode 签名是分发身份；Tauri updater 签名是更新完整性校验。二者职责不同，不能互相替代。

## 版本号

版本参数必须是不带 `v` 的语义版本，例如 `<major>.<minor>.<patch>`；发布 tag 由脚本自动变为 `v<version>`。

如果要在源码分支中显式提交版本变更，只使用：

```bash
npm run release:bump -- <version>
```

它同步修改 `package.json`、`package-lock.json`、Tauri 通用/macOS/Windows 配置和 `src-tauri/Cargo.toml`。不要手工只改其中一个文件。

`release:desktop` 的 workflow 与本地 `release:mac:upload` / `release:windows:x64` 会在自己的流程中调用同一版本同步逻辑，因此不要求预先单独执行 `release:bump`。云端发布命令反而要求当前工作树干净且 HEAD 已推送到 `origin/main`。

## 路径 A：GitHub Actions 双平台发布

这是同时发布 macOS 与 Windows 的推荐路径：

```bash
npm run release:desktop -- <version>
```

本地 preflight 会验证：

- `gh` 已安装并登录 GitHub；
- MAIN 仓库中的两个 updater 签名 Secrets 均存在；
- MAIN 仓库中尚不存在同版本 Release；
- 工作树干净；
- 当前 HEAD 与 `origin/main` 完全一致。

可选参数：

```bash
npm run release:desktop -- <version> --draft
npm run release:desktop -- <version> --prerelease
npm run release:desktop -- <version> --no-watch
npm run release:desktop -- <version> --dry-run
```

workflow `build-desktop.yml` 在隔离 runner 中构建 macOS Apple Silicon 与 Windows x64，生成 updater 签名和 `latest.json`，并随下载包一起发布到 MAIN 仓库的同一个 Release。`--dry-run` 只打印 workflow 命令。`--no-watch` 触发后立即返回。

如果同版本 Release 已存在，`release:desktop` 会在触发前拒绝。需要重发时应使用新版本；不要把公开过的版本号静默替换成另一组二进制。

## 路径 B：本地分平台发布

GitHub Actions 不可用时，可以在对应原生系统上构建。两个平台脚本都会同步版本、清理 `tauri-app` 构建缓存、核验产物版本、生成 updater 签名与 manifest；`--skip-build` 会复用现有产物，只适合已经确认产物与版本完全匹配的恢复场景。

### macOS Apple Silicon

默认从仓库外读取：

```text
~/.config/main/tauri-updater.key
~/.config/main/tauri-updater.pwd
```

也可以使用 `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PATH`，或传 `--signing-key-file`。如果同目录存在 `.pub` 文件，脚本会核对它与 `src-tauri/tauri.conf.json` 中的 updater 公钥。

执行：

```bash
npm run release:mac:upload -- <version>
```

### Windows x64

在 Windows 真机或 VM 中安装 Visual Studio Build Tools 的 C++ desktop / MSVC x64 工具链，然后执行：

```powershell
npm run release:windows:x64 -- <version>
```

脚本固定构建 `x86_64-pc-windows-msvc`，因此 Windows ARM VM 也会产出面向 Windows x64 的包。

### 本地发布选项

两个平台共享的主要选项：

- `--no-upload`：只构建、签名和暂存，不写 GitHub Release；
- `--skip-build`：复用现有 target 产物，仍做版本核验；
- `--draft` / `--prerelease`：设置公开 Release 状态；
- `--release-repo <owner/repo>`：覆盖默认的 MAIN 仓库。更新资产随下载包上传，也可用 `--update-repo <owner/repo>` 单独指定更新仓库。
- `--no-merge-existing-latest`：不合并同版本已存在的另一平台 manifest；
- `--update-existing-notes` / `--keep-existing-notes`：没有该版本的说明归档时，控制已有 Release 文案。

本地暂存目录为：

```text
release-output/local/v<version>/assets/
```

默认会合并同版本现有 `latest.json`，所以 macOS 与 Windows 谁先上传都可以。后执行的平台不得删除另一平台已经存在的 manifest entry。

## 发布说明来源

先编写 `docs/releases/Release_Notes_<version>_ZH.md`。GitHub Actions、本地发布与公开资产暂存均优先使用该文件的完整内容，统一写入 GitHub Release 正文、发布说明资产和 updater `latest.json` 的 `notes`；同版本分平台补传也不能保留与归档不一致的旧文案。空归档会使发布失败；不存在归档时才使用脚本生成说明的兼容路径。

应用「系统设置 → 关于」读取 MAIN Releases 的 `latest.json`，展示其中的 `notes`，并链接到对应版本的 Release。修正发布文案时，应同步更新 GitHub Release 正文、发布说明资产和 `latest.json`。

## 路径 C：仅生成本机测试包

这些命令不发布 GitHub，也不生成一套可直接用于应用内更新的双平台 feed：

```bash
npm run build:mac:share
```

生成 ad-hoc signed 的 Apple Silicon 分享 zip：

```text
src-tauri/target/aarch64-apple-darwin/release/bundle/macos/MAIN-<version>-macOS-apple-silicon-unsigned-share.zip
```

Windows PowerShell：

```powershell
npm run build:windows:portable
npm run build:windows
```

前者在 portable 目录生成 Windows ZIP，归档内含同级的 exe、`scripts` 与 `browser-runtime`。后者生成 NSIS/MSI。未使用 Developer ID / notarization 或 Windows 代码签名证书时，系统可能显示未知开发者或 SmartScreen 警告；不能把这种测试包描述为已完成正式平台签名。

macOS Apple Silicon 和 Windows x64 的桌面包默认携带 Playwright Core 和运行时清单。应用优先复用可用的本机浏览器，必要时按需下载 Chromium Headless Shell。需要构建自带完整浏览器运行时的离线包时，设置 `MAIN_BUNDLE_BROWSER_RUNTIME=1`。

## 公开资产契约

MAIN 的每个正式桌面版本包含以下资产。

```text
MAIN_<version>_macOS_apple_silicon.zip
MAIN_<version>_windows_x64.zip
release_notes.md
MAIN_<version>_updater_darwin_aarch64.app.tar.gz
MAIN_<version>_updater_darwin_aarch64.app.tar.gz.sig
MAIN_<version>_updater_windows_x86_64.exe
MAIN_<version>_updater_windows_x86_64.exe.sig
latest.json
```

发布说明可以包含源码仓库链接、commit 摘要与变更文件名，但不能包含 Secrets、签名材料、个人会话或私有构建日志。

## 发布后验收

1. 检查 `MAIN/releases/tag/v<version>` 包含 macOS Apple Silicon 和 Windows x64 的 ZIP 与发布说明。
2. 检查同一个 Release 包含这两个平台的 updater、各自的 `.sig` 和 `latest.json`。
3. 校验 `latest.json` 是合法 JSON，version 正确，平台映射为 `darwin-aarch64` 与 `windows-x86_64` 及其安装包别名。
4. 确认 manifest URL 指向 MAIN Releases 的同版本资产，签名字段非空。
5. 在一台干净机器上分别解压/安装下载包，验证启动、版本显示和更新检查。
6. 确认官网的 MAIN Releases 链接以及 `/releases/latest/download/latest.json` 都解析到本次正式发布的版本。
7. 按本次变更复核 README 的下载链接、平台支持、快速开始和功能描述，修正受影响的内容。

任何资产缺失、版本不一致或签名不匹配都应终止发布，不得用手工改写 `latest.json` 掩盖失败。
