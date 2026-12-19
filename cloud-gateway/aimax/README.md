# AI Max Codex Gateway

这是一个可选的文本协议适配示例，提供 `/v1/responses` 的文本子集，把输入转发给自定义云端 HTTP API。开发 MAIN 桌面端无需先启动它。网关不支持 Agent 工具调用。

## 快速开始

在 MAIN 仓库根目录执行下列操作。`server.mjs` 从**启动目录**加载 `.env`，同名进程环境变量优先。若已有 `.env`，只补充需要的键，避免覆盖现有配置。

```bash
cp -n cloud-gateway/aimax/.env.example .env
```

把占位符替换成本地配置。真实密钥仅保存在本地或进程环境中，避免提交或粘贴到日志。

```env
UPSTREAM_BASE_URL=https://your-cloud-model.example.com
UPSTREAM_PATH=/chat/completions
UPSTREAM_API_KEY=your-upstream-key
UPSTREAM_MODEL=ai-max-cloud
PORT=8787
```

网关没有入站身份校验。直接运行 `npm run aimax:gateway` 时，脚本调用 `listen(port)`，日志里的回环地址并不限制监听接口。在本机试用时，可用导出的 `createServer` 显式绑定回环地址。

```bash
node --input-type=module -e "import { createServer } from './cloud-gateway/aimax/server.mjs'; createServer().listen(Number(process.env.PORT || 8787), '127.0.0.1')"
```

在另一个终端检查服务。若修改了 `PORT`，同步调整以下示例的端口。`/health` 只说明本地服务在响应，实际转发还依赖上游配置。

```bash
curl http://127.0.0.1:8787/health
```

## Codex 配置示例

下面是文本客户端的配置示例。请根据实际客户端使用的协议与能力选择。

```toml
model_provider = "aimax"
model = "ai-max-cloud"

[model_providers.aimax]
name = "AI Max Cloud"
base_url = "http://127.0.0.1:8787/v1"
env_key = "AIMAX_API_KEY"
wire_api = "responses"
stream_idle_timeout_ms = 300000
```

客户端如需非空 `AIMAX_API_KEY`，可在客户端进程中设置占位值。网关向上游发送请求时优先读取网关进程的 `UPSTREAM_API_KEY`，缺省时会回退到同一进程的 `AIMAX_API_KEY`。请把两者分开配置。

```bash
export AIMAX_API_KEY=local-dev-key
```

## 上游接口约定

网关向上游发送 Chat Completions 风格的请求。以下示例假设客户端指定了 `stream`、`temperature` 和 `max_output_tokens`，其中 `max_output_tokens` 映射为 `max_tokens`。

```json
{
  "model": "ai-max-cloud",
  "messages": [
    { "role": "system", "content": "..." },
    { "role": "user", "content": "..." }
  ],
  "stream": true,
  "temperature": 0.2,
  "max_tokens": 4096
}
```

流式响应支持以下常见格式：

```text
data: {"choices":[{"delta":{"content":"你好"}}]}

data: {"text":"你好"}

data: [DONE]
```

上游请求和增量文本解析见 `adapter.mjs`，HTTP 转发见 `server.mjs`，下游响应封装见 `responses.mjs`。修改适配逻辑后可从仓库根目录运行 `npm run test:aimax-gateway`，用例使用本地模拟上游，不需要真实 API 密钥。

## 当前范围

- 已支持：文本输入、文本输出、非流式响应、SSE 流式响应、上游错误转换、长连接保活。
- 暂不支持：图片、文件、工具调用、Claude Messages 协议。
