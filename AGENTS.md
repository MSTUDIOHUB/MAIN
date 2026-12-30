# MAIN 开发入口

修改前先读 [AGENT.md](AGENT.md)。只要求评估时查证后给结论，实施时保留无关改动。

通用软件与 Unity 开发并重。模型在授权内根据真实反馈选择行动、纠错，运行时核对权限、版本和验收证据。先看交付是否达标，再比较用户接手次数和等待时间。

Runtime 的[内核](src/lib/runtime/)和[执行适配层](src/store/runtime/)共用同一套事件与会话协议。按[问题索引](docs/README.md)查当前调用链与回执，修复根因。历史案例仅用于复现。

跨会话绑定委托、回合内 KV 前缀稳定（只追加锚点与动态工具、非严格端点不中途改写原生历史、常规推进不翻转 `tool_choice`）、按目标精确失效子任务写租约与副作用栅栏落盘属于硬性不变量，详见 [AGENT.md](AGENT.md) 与[运行内核](docs/RUNTIME_KERNEL_INVARIANTS.md)。
