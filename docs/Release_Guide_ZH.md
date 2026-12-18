# MAIN 桌面打包与公开发布指南

> 状态：现行规范
> 事实源：`package.json`、`scripts/release-desktop.mjs`、`scripts/release-local.mjs`、`scripts/release-windows-cross.mjs`、`scripts/release-desktop-publish.mjs`、`scripts/release_tools.mjs` 与 `.github/workflows/build-desktop.yml`。以脚本的 `--help` 和当前 workflow 为准。

## 按任务选入口

普通代码或文档修改的检查见[测试与回放](TESTING_AND_REPLAY.md)。下表各行是独立操作，仅在用户要求相应交付物时选用。在已有未提交工作的目录中，先核对会改动版本文件、清理构建缓存或触发外部发布的命令。

| 目标 | 入口 | 会发生什么 |
| --- | --- | --- |
| 预览 Actions 触发命令 | `npm run release:desktop -- <version> --dry-run` | 只打印命令，跳过发布前检查，不能据此判断发布条件已满足 |
| 仅测试单个平台的安装包 | 路径 D | 生成本机测试包，不上传 |
| 核对双平台签名产物 | 路径 B 的 `--no-upload` | 在 Apple Silicon Mac 上实际构建、签名和暂存 |
| 上传到 GitHub | 按需选择路径 A、B 或 C | 默认会触发远端构建或上传。`--draft` 同样会上传，`--no-watch` 仅取消本地等待 |

## 仓库与密钥边界

源码、安装包和更新资产集中在 [MSTUDIOHUB/MAIN](https://github.com/MSTUDIOHUB/MAIN)。安装包和签名更新资产上传至对应版本的 GitHub Release。GitHub Actions 使用加密存储的 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，发布任务通过具备 `contents: write` 权限的内置 `GITHUB_TOKEN` 上传资产。Secrets、签名私钥、证书和本地运行状态始终留在仓库内容之外。

归档的 [`MAIN-Releases`](https://github.com/MSTUDIOHUB/MAIN-Releases) 保留历史下载链接。归档的 [`MAIN-UpdateFeed`](https://github.com/MSTUDIOHUB/MAIN-UpdateFeed) 保留 2.5.1 过渡清单。仍使用旧更新地址的客户端依靠该清单下载 MAIN Releases 中的签名更新包，安装 2.5.1 后直接查询 MAIN Releases。移除旧更新源或过渡清单会中断这些客户端的自动升级。

Apple Developer 与 Windows Authenticode 签名是分发身份；Tauri updater 签名是更新完整性校验。二者职责不同，不能互相替代。

## 版本号

版本参数必须是不带 `v` 的语义版本，例如 `<major>.<minor>.<patch>`；发布 tag 由脚本自动变为 `v<version>`。

如果要在源码分支中显式提交版本变更，只使用：

```bash
npm run release:bump -- <version>
```

它同步修改 `package.json`、`package-lock.json`、Tauri 通用/macOS/Windows 配置、`src-tauri/Cargo.toml` 和 `src-tauri/Cargo.lock`。

走 Apple Silicon 本地双平台发布时，先同步版本并将源码提交推送到 `origin/main`。`release:desktop` 的 workflow 与本地分平台脚本 `release:mac:upload`、`release:windows:x64` 会在构建时同步版本。

## 路径 A：GitHub Actions 双平台发布

使用 GitHub 托管 runner 构建并发布两个平台。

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

## 路径 B：在 Apple Silicon Mac 上本地构建并发布两个平台

同一台 Mac 可以构建 Apple Silicon 应用包，并用 `cargo-xwin` 交叉构建 Windows x64 的 NSIS 更新安装包和便携 ZIP。该命令在本机顺序构建与核验两个平台，随后直接上传 GitHub Release。Windows MSI 可使用后面的 Windows 原生构建路径。[Tauri 的 Windows 交叉构建说明](https://v2.tauri.app/distribute/windows-installer/#build-windows-apps-on-linux-and-macos)

### 准备工具和源码

安装 Xcode 命令行工具、Node.js、Rust stable、Python 3 和 Homebrew。要上传至 GitHub，还需安装 `gh` 并登录有 MAIN 仓库写权限的账号。

```bash
brew install llvm lld makensis sevenzip minisign
rustup target add aarch64-apple-darwin x86_64-pc-windows-msvc
cargo install --locked cargo-xwin
npm ci
```

复用下文所述的 Tauri 更新签名密钥。先用 `npm run release:bump` 同步目标版本，并编写 `docs/releases/Release_Notes_<version>_ZH.md`。上传模式要求工作树干净，当前提交与 `MSTUDIOHUB/MAIN` 的 `main` 分支一致。

### 构建、检查和发布

仅在本机构建并核验时使用以下命令。

```bash
npm run release:local:desktop -- <version> --no-upload
```

如果目标是正式发布，使用下一条命令。它会执行构建及上传，不需要先跑上面的命令。

```bash
npm run release:local:desktop -- <version>
```

`--no-upload` 在本机生成并核验两套发布包、签名、说明和合并后的 `latest.json`。每次构建的产物都有独立路径 `release-output/local/desktop/v<version>-<后缀>/assets/`。正式上传时，脚本先创建草稿，确认八个远端资产的 SHA-256 与本地一致，然后公开发布。加 `--draft` 保持草稿，加 `--prerelease` 发布预发布版本。带版本后缀的版本号也会作为预发布处理。

同版本已有 Release 或草稿时，命令会停止并提示检查。如上传中断，先在 GitHub 检查草稿，再决定是否保留或删除草稿后重试。正式版本需高于已有的正式版本。

同一个检出目录一次只允许一个本地发布流程。如果上次构建被强制结束，确认没有发布进程仍在运行后，可清理 `release-output/local/.build-lock` 再重试。

交叉构建可以检查 Windows 二进制与包内容。安装、启动和应用内升级需要在 Windows 上验收。

## 路径 C：本地分平台发布

GitHub Actions 不可用时，可以在对应原生系统上构建。两个平台脚本都会同步版本、清理 `tauri-app` 构建缓存、核验产物版本、生成 updater 签名与 manifest；`--skip-build` 会复用现有产物，只适合已经确认产物与版本完全匹配的恢复场景。

### macOS Apple Silicon

默认从仓库外读取：

```text
~/.config/main/tauri-updater.key
~/.config/main/tauri-updater.pwd
```

可通过 `TAURI_SIGNING_PRIVATE_KEY_PATH` 或 `--signing-key-file` 指定密钥文件，也可通过 `TAURI_SIGNING_PRIVATE_KEY` 提供密钥内容。如果存在同名 `.key.pub` 文件，脚本会核对配置中的 updater 公钥。本地双平台命令还会用配置公钥验签两个更新包。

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

## 路径 D：仅生成本机测试包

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

GitHub Actions 双平台发布与本地双平台发布均上传以下八个资产。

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

GitHub 还会根据发布标签生成页面上的 `Source code (zip)` 和 `Source code (tar.gz)`。两条发布路径的源码归档遵循同样的机制。[GitHub Release 源码归档说明](https://docs.github.com/en/repositories/working-with-files/using-files/downloading-source-code-archives)

发布说明可以包含源码仓库链接、commit 摘要与变更文件名，但不能包含 Secrets、签名材料、个人会话或私有构建日志。

## 发布后验收

1. 检查 `MAIN/releases/tag/v<version>` 包含 macOS Apple Silicon 和 Windows x64 的 ZIP 与发布说明。
2. 检查同一个 Release 包含这两个平台的 updater、各自的 `.sig` 和 `latest.json`。
3. 校验 `latest.json` 是合法 JSON，version 正确，平台映射为 `darwin-aarch64` 与 `windows-x86_64` 及其安装包别名。
4. 确认 manifest URL 指向 MAIN Releases 的同版本资产，签名字段非空。
5. 在一台干净机器上分别解压/安装下载包，验证启动、版本显示和更新检查。
6. 正式发布后确认官网的 MAIN Releases 链接和 `/releases/latest/download/latest.json` 指向本次正式版。核对草稿或预发布时查看对应版本资产，保留现行正式版更新入口。
7. 按本次变更复核 README 的下载链接、平台支持、快速开始和功能描述，修正受影响的内容。

任何资产缺失、版本不一致或签名不匹配都应终止发布，不得用手工改写 `latest.json` 掩盖失败。
