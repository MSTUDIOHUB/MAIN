# MAIN 远程工作台部署指南（workers.dev）

**已经有中继地址的用户只需看第 4 节。** 普通用户无需 Cloudflare 账号，也无需安装或登录 Wrangler。

## 在 MAIN 里一键部署

适合个人首次创建中继。手机网页和中继程序已随桌面版打包，无需下载源码、安装 Node.js 或运行终端命令。

1. 登录 [Cloudflare 控制台](https://dash.cloudflare.com/)，在 **Workers & Pages** 设置并复制自己的 `workers.dev` 子域名。进入[账户 API 令牌页](https://dash.cloudflare.com/?to=/:account/api-tokens)（控制台左侧 **管理账户 → 设置 → 访问管理 → 账户 API 令牌**；也可在右上角头像的[个人资料 → API 令牌](https://dash.cloudflare.com/profile/api-tokens)创建），点击 **创建令牌**：可直接使用 **Edit Cloudflare Workers** 模板，或选择 **从头开始** 添加 **Workers 脚本：写入/编辑** 与 **账户设置：读取** 权限，账户资源仅限目标账户。参见 [Cloudflare 账户令牌说明](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/)与[创建令牌说明](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)。
2. 在 MAIN 的「系统设置 → 手机远程控制 → 云中继」填入子域名，点击「一键部署」。例如填入 `alice.workers.dev` 会创建 `https://main.alice.workers.dev`。也可以填写完整新地址指定 Worker 名称，例如 `https://my-relay.alice.workers.dev`。填入令牌，核对目标，点击「确认发布并连接」。
3. MAIN 通过 [Workers API](https://developers.cloudflare.com/api/workers/methods/create/) 创建新 Worker，[上传内置网页](https://developers.cloudflare.com/workers/static-assets/direct-upload/)，并配置 SQLite Durable Object 和仅限邀请码的注册。MAIN 会生成邀请码，保存在电脑的中继凭据中，并作为 Worker 密钥发布。验证通过的 Cloudflare 令牌会保存在本机加密凭证存储（macOS 钥匙串 / Windows DPAPI / 受限权限文件）中供后续一键更新使用，不会发给模型或写入网页存储，可随时在部署/更新弹窗中清除或替换，也可在 Cloudflare 撤销。
4. 等待 MAIN 验证和连接中继，用自己的手机扫描二维码。网络传播可能需要一点时间。如果已发布但未连上，稍后直接连接即可。若上传中断，可在同一电脑使用同一地址重试。MAIN 只继续自己记录的未完成部署。其他同名 Worker 请改用新名称，或直接连接已部署的中继。

网页地址公开，配对需要二维码。资源计入你的 Cloudflare 账户配额。首次发布不配置可选的 Web Push 密钥，普通配对和远程操作无需它们。

## 手动部署与维护

以下第 1 至 3 节供需要手动部署或更新服务的管理员使用。Wrangler 是 Cloudflare 的发布工具。

手机网页和加密中继部署在同一个 Cloudflare Worker 上。电脑运行 MAIN，手机通过浏览器连接。**保留现有 AWS DNS、域名服务器和 VPS 配置**。整个流程无需将主域名添加到 Cloudflare，无需给 Route 53 增加记录，也无需在 VPS 上安装程序或开放端口。

[wrangler.toml](wrangler.toml) 已设置 `workers_dev = true`，没有自定义域名路由。Cloudflare 会为账号分配一个子域名，完整地址格式为 `https://main.<账号子域名>.workers.dev`。尖括号只是占位符。请复制实际部署结果，避免把邀请码发到别人的地址。[Cloudflare 的 workers.dev 说明](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)建议该域名用于个人项目和测试。

## 1. 准备账号和本地环境

1. [注册或登录 Cloudflare](https://dash.cloudflare.com/)，进入 **Workers & Pages**。如果提示设置 `workers.dev` 子域名，选择一个可用名称。若看到迁移 DNS 或更改 Nameserver 的引导，请返回 Workers & Pages。
2. 准备 Node.js 22.19 或更新的受支持版本及 npm。在 Mac 上打开终端，从 MAIN 仓库根目录执行以下命令。若已经安装好对应依赖，可跳过安装。网页会复用仓库根目录的 React 组件。
3. 如果账号内已有同名 Worker，先核对它是否就是要更新的 MAIN 中继。同名发布会更新现有服务。

```bash
node --version
npm ci
npm --prefix remote-web ci
cd cloud-gateway/remote-relay
npm ci
npx wrangler login --use-keyring --scopes account:read user:read workers_scripts:write
npx wrangler whoami
```

在浏览器完成授权，确认终端显示目标 Cloudflare 账号。后续命令均在 `cloud-gateway/remote-relay` 目录执行。

## 2. 检查并发布

先做本地检查，最后一条只预演部署。

```bash
npm run typecheck
npm test
npm run deploy -- --dry-run
```

检查通过后选择一种发布方式。发布命令先构建网页，再上传 Worker 和 SQLite Durable Object。两种方式都需要桌面生成的一次性二维码才能配对手机。

### 允许其他用户只填地址注册电脑

```bash
npm run deploy:open
```

该命令为本次发布设置 `ALLOW_OPEN_REGISTRATION=true`。任意知道地址的人都能注册自己的电脑，产生的流量和存储计入运营者账号。请关注账号用量。若已配置非空的 `RELAY_INVITE_CODES`，邀请码优先，服务仍为私有。**以后更新免邀请码服务也用这条命令**，普通发布会重新应用仓库默认的关闭注册配置。

### 仅允许持有邀请码的人注册电脑

```bash
npm run deploy
npx wrangler secret put RELAY_INVITE_CODES
```

首次发布按提示输入独立随机邀请码，多个邀请码用英文逗号分隔。常规更新保留原有密钥，只需运行第一条命令。不要把邀请码写进命令参数、源码或配对链接。

## 3. 确认服务已上线

以发布回执中的正式地址为准。默认 Worker 名为 `main`，对应 `https://main.<账号子域名>.workers.dev`。正式地址也可从 **Workers 和 Pages → main → 设置 → 域和路由** 获取。若只有账号子域名，列表显示 `No projects found`，说明当前账号还没有可用的 Worker，需要完成上面的发布步骤。

打开正式地址应出现扫码引导。在地址后加 `/health` 应返回 JSON，其中 `ok` 为 true，`service` 为 `main-remote-relay`。按 `registrationMode` 判断连接条件。

| 状态 | 用户操作 |
| --- | --- |
| `open` | 电脑只填中继地址 |
| `invite` | 按桌面提示填写此中继的邀请码 |
| `closed` | 管理员需选择开放注册或配置邀请码 |
| HTTP 404 / 1042 | 核实是否已实际发布、Worker 名与账号子域名是否匹配、生产路由是否启用。刚发布可稍后重试 |

[Cloudflare 错误说明](https://developers.cloudflare.com/workers/observability/errors/)列出了 1042 的可能原因。HTTP 健康检查成功后，仍需在 MAIN 中确认连接和扫码结果。

## 4. 普通用户如何连接

1. 在电脑 MAIN 打开「系统设置 → 手机远程控制」，填写管理员提供的可信 HTTPS 地址。直接打开该网址可查看指引并复制中继地址。
2. 点击「连接并生成二维码」。如服务器需要邀请码，在电脑端填写后再次连接。已连接的电脑点击「生成配对二维码」。旧版桌面需先保存地址并开启远控，等待已连接后生成二维码。
3. 用自己的手机相机在五分钟内扫码，打开相机提示的链接。请勿分享二维码或配对链接。手机不用输入邀请码。电脑要保持联网、唤醒并运行 MAIN。
4. 进入工作台后核对当前项目。已配对手机可以访问 MAIN 的全部项目和聊天，具体见[使用说明](../../docs/REMOTE_CONTROL.md)。若更换服务，请确认之前配对设备的撤销状态，在新地址重新配对。

## 5. 可选的锁屏推送

仅使用聊天、审批及网页操作时可跳过此节。需要浏览器 Web Push 时，首次生成 VAPID 密钥并妥善保管。后续部署应保留同一对密钥。

```bash
npm run generate-vapid
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_SUBJECT
```

分别填入对应值，不含变量名和等号。`VAPID_SUBJECT` 使用自己可收信的 `mailto:邮箱地址`，生成脚本中的邮箱仅为示例。不要公开私钥。随后在手机端允许通知并测试。iPhone 请先通过 Safari 将网页添加到主屏幕，再从主屏幕打开并授权。更换网页域名后需要重新订阅。

## 6. 后续维护

- **更新网页或中继**。在本目录按现有注册模式运行 `npm run deploy:open` 或 `npm run deploy`。依赖锁文件有变动时先按第 1 节安装对应依赖。桌面端代码更新需要另行运行或打包新版 MAIN。
- **无法访问网页**。核对 Wrangler 输出与控制台的正式地址，分别在手机和电脑上检查 `/health`。若当前网络无法访问 `workers.dev`，可换网络交叉验证，保留 AWS DNS 不变。
- **网页可打开，桌面连接失败**。检查地址、邀请码、电脑网络以及当前网络是否允许加密 WebSocket。修改邀请码后需同步更新桌面端。
- **手机丢失**。在桌面端移除该设备，等待中继确认。修改注册邀请码不能替代撤销已有设备的配对。
