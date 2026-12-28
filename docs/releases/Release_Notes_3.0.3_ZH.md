# MAIN 3.0.3 发布说明

**第 6 只敌人，放得下吗？**

假设每帧能拿出 16 毫秒处理敌人，每只要 3 毫秒。在 MAIN 3.0.3 里，试着把下面这句话发到聊天框。

> /可视化 做一个帧预算滑块，敌人数量从 1 到 20，默认 5。每只耗时 3 毫秒，显示总耗时和是否超过 16 毫秒。

![MAIN 交互预览。滑块停在 6 只，总耗时 18 毫秒，超出预算。](https://raw.githubusercontent.com/MSTUDIOHUB/MAIN/df1b34194a48bfb457e6c6e751d04d09240d6012/docs/main-manual/assets/screenshots/canvas-visualize-budget.png)

从 5 拖到 6，15 毫秒变成 18 毫秒。点「引用当前结果」，接着问「如果同屏要放 8 只，每只得省下多少时间？」滑块在本地计算，拖动时无需等待模型。这里用的是假设值，实际耗时还要在项目里测。

## 在回答里试，在画布上查

- **让数字可以点选。** 用 `/可视化` 或 `/visualize` 生成交互图表和试算工具。把折线图切成柱状图，隐藏一个系列，点选异常月份，直接带着选中的数据追问。
- **从一行改动追到受影响的文件。** 在变更摘要里点「分析依赖」，沿引用路径跳到源码。Canvas 项目地图支持 C#、TypeScript / JavaScript、Godot GDScript 和 Markdown。想让 MAIN 复查某条路径，可以把它引用回原会话。
- **把“右边再挪一点”圈给 MAIN 看。** 并排打开两张验证截图，分别框选、编号、写意见。点「引用全部批注与截图」，图和意见会按顺序追加到输入框，原草稿保留。未发送的批注只在当前窗口暂存，刷新前记得保留需要的内容。

## 几件事一起做，随时能改主意

在项目里试试 `/协作 修复背包排序和音量设置保存问题，分别验证`。主会话可以把独立修改分给多个会话。成员交回草稿，主会话核对后写入、运行测试。电脑和手机都能展开侧栏查看各自进度。习惯先看方案？在计划审阅时勾选「批准后开启多会话协作」即可。

任务跑到一半，刚想起「还要兼容旧存档」？展开「已排队」，对这条纯文字消息点**引导**，下一次模型请求就会带上它。「更新文档」可以留在队列里稍后处理。每条待发消息也能单独撤回编辑或删除。

## 长任务里，更容易看清进度

- **提问听你的。** 说「先问我再做」，MAIN 会等你回答再开始。说「不清楚的地方可以问我」，它可以先查项目，遇到关键选择再问。答复和操作审批各自独立。
- **进度有据可查。** 清单区分「已写入」「部分完成」「待处理」，展开就能看到还缺哪些检查。进度胶囊保留标为「未核验」的说明，方便回看模型尝试过什么。
- **减少重复等待。** 长任务压缩上下文时优先保留待改源码，改善本地模型的缓存复用。模型静默生成工具参数时，减少被误判为推理超时的情况。

## 升级与下载

**从 3.0.2 升级**　保存工作，打开「系统设置 → 关于 → 检查更新」，确认后安装。

**远程使用有变化。** 本版移除了飞书集成。可通过[手机网页工作台](https://github.com/MSTUDIOHUB/MAIN/blob/v3.0.3/docs/REMOTE_CONTROL.md)使用局域网直连或云中继。手机配色现在独立保存，夜里切到纯黑，电脑仍用原来的主题。自建云端网页请同步更新，以使用新的协作界面。

| 平台 | 下载 |
| --- | --- |
| macOS Apple Silicon | [MAIN_3.0.3_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v3.0.3/MAIN_3.0.3_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_3.0.3_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v3.0.3/MAIN_3.0.3_windows_x64.zip) |

macOS 应用使用本地临时签名，未经 Apple 公证。Windows 包由本地交叉编译生成，未经 Authenticode 签名，尚未在 Windows 真机验证安装和升级。

[更多画布示例](https://github.com/MSTUDIOHUB/MAIN/blob/v3.0.3/docs/main-manual/canvas.md) · [完整变更](https://github.com/MSTUDIOHUB/MAIN/compare/v3.0.2...v3.0.3) · [最新正式版](https://github.com/MSTUDIOHUB/MAIN/releases/latest) · [问题反馈](https://github.com/MSTUDIOHUB/MAIN/issues)
