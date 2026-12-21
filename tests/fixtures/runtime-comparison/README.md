# Runtime 本地对照

在两个隔离工作树中使用相同的评测文件。每版分别安装锁定依赖、构建前端和本地 `runtime_tool_bridge`，一次只启动一个测试。对照版只同步评测脚本、测试和样本。保留生成目录及检查结果，不向仓库提交其中的会话和日志。

下面的示例使用 Node 26，要求本机回环地址上的 oMLX 仅加载一个指定模型。先检查空闲与缓存状态。用 `prepare-runtime-comparison.mjs` 一次性生成相同种子，复制到每轮新目录，确保其中的 TypeScript 检查使用同一编译器路径。样本号为 1、2、3，`read` 会改变文件名、行数和问题。其他任务为 `csv`、`editor`、`unity`。最后一种需要额外传入独立 TestCli 种子目录。

```sh
export OMLX_MODELS='<唯一已加载模型>'
export OMLX_ENDPOINT=http://127.0.0.1:8000/v1
root=$(mktemp -d)
root=$(cd "$root" && pwd -P)
node scripts/prepare-runtime-comparison.mjs csv 1 "$root/seed"
cp -R "$root/seed" "$root/run"
export REAL_OMLX_WORKSPACE="$root/run/workspace"
export REAL_OMLX_SESSION_STORE_PATH="$root/run/session.db"
export MAIN_SKILL_APP_DATA="$root/run/skills"
export REAL_OMLX_COMPARISON=1 REAL_OMLX_TEST_GREP='isolated runtime comparison'
export REAL_OMLX_FIXTURE=csv REAL_OMLX_EXECUTION_TIMEOUT_MS=480000
node scripts/run-real-omlx-plan-e2e.mjs
```

比较协议固定本地模式、32768 输入配置和工作区写入与 shell 测试授权。只接受回环模型流。仅在自己检查过的、无敏感文件的副本中运行。测试桥不会替代操作系统沙箱。Unity 使用 `REAL_OMLX_FIXTURE=unity`，脚本修改和 Play Mode 验收分开。每轮保留版本、二进制摘要、唯一加载模型和缓存状态。预热未控制时不能宣称冷启动提速。

- `measurement.json` 的 CSV 验收由项目外的行为和类型检查得出。其他任务的 `acceptance` 初始保持未知。将独立结论写入另存的报告，保留原始文件。只读逐条核对实际文件、除数为零、非空数组也会访问长度下标两处错误及文件摘要。
- 编辑器在 Chromium 操作真实页面。仅桌面文件选择与桥接接口由测试提供，实际读写临时文件。设置 `RUNTIME_EDITOR_WORKSPACE` 后运行 `PLAYWRIGHT_SKIP_WEB_SERVER=1 npx playwright test runtime-comparison-oracles.spec.ts -g "check the submitted"`。
- Unity 按 [多球验收方法](../unity/testcli-multiball/README.md) 在新副本运行。保留 CLI 退出码。在命令前记录毫秒时间戳 `RUNTIME_UNITY_STARTED_MS`，将本次唯一 XML 路径传入 `RUNTIME_UNITY_XML`。用同一 Playwright 文件的 `-g "check fresh Play Mode"` 核对。崩溃和缺失结果需单列。
- `node scripts/runtime-comparison.mjs baseline.json candidate.json` 只对条件吻合、验收通过且有可比用量的两次记录计算差值。耗时各列允许重叠，不能相加。独立界面等待没有直接测量时保持未知。
