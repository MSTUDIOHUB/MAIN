# MAIN 3.0.6 发布说明

在普通对话里描述想画的场景，收到原画后可以接着说「把这张图转成 64 色像素画，保留原图」。想调整细节时，从「本轮产物」打开图片，创建画布草稿，继续在 Canvas 里编辑。

## 在对话里绘图

- **文生图和图生图**　当前执行模型根据请求选择工具，调用设置中选定的本地图片模型。可以上传参考图、引用同一会话的 PNG 附件，或在授权后使用项目图片。无需安装第三方绘图技能。
- **保存与核对**　默认把 PNG 发到对话里，下载时读取完整原件。需要写入项目时，请指定新的 PNG 路径。保存工具会检查写入权限，已有文件不会被覆盖。复核项目成图时，MAIN 会核对模型看到的图片和实际保存的文件版本。

## 在 Canvas 中制作 2D 素材

- **选择原画或像素画**　在「2D 绘图」中选择画幅、种子、采样步数和重绘幅度。也可以先用当前执行模型优化提示词，查看修改后再决定是否采用。
- **从原图调整效果**　用分隔线对比处理前后，调整像素网格、色数、描边和抖动。可以将纯色背景转为透明，使用画笔、橡皮擦修改画面，或从精灵图集中切出单帧。
- **分件与补画**　为透明素材手动划分部件，或让支持视觉输入的本地执行模型建议选区。可以调整选区，再按需用图片模型补画被遮挡的主体。导出的部件保持原来的相对位置。

## 使用本地图片模型

在「系统设置 → 本地引擎配置 → 图片模型」选择本机权重。当前文生图、图生图和补画支持 Apple Silicon Mac 上的 MFLUX Z-Image 和 Z-Image Turbo，需要另行安装运行环境和权重。出图使用独立进程，MAIN 会保留聊天模型。若要让对话和审图也在本机完成，请同时选择支持工具调用和视觉输入的本地执行模型。

macOS 和 Windows 都可以对已有图片进行手绘、像素化、纯色抠图和精灵图集切分，这些操作无需图片模型。

## 升级与下载

升级前请先保存工作，在「系统设置 → 关于 → 检查更新」中确认安装，也可以下载对应平台的压缩包。

| 平台 | 下载 |
| --- | --- |
| macOS Apple Silicon | [MAIN_3.0.6_macOS_apple_silicon.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v3.0.6/MAIN_3.0.6_macOS_apple_silicon.zip) |
| Windows x64 | [MAIN_3.0.6_windows_x64.zip](https://github.com/MSTUDIOHUB/MAIN/releases/download/v3.0.6/MAIN_3.0.6_windows_x64.zip) |

两个平台的应用内更新包均使用 Tauri 更新签名。macOS 应用使用本地临时签名，未经 Apple 公证。Windows 包在 macOS 上交叉编译，未经 Authenticode 签名，尚未在 Windows 真机验证安装、启动和升级。

[Canvas 绘图指南](https://github.com/MSTUDIOHUB/MAIN/blob/v3.0.6/docs/main-manual/canvas.md#2d-绘图) · [本地模型配置](https://github.com/MSTUDIOHUB/MAIN/blob/v3.0.6/docs/main-manual/local-models.md) · [完整变更](https://github.com/MSTUDIOHUB/MAIN/compare/v3.0.5...v3.0.6) · [问题反馈](https://github.com/MSTUDIOHUB/MAIN/issues)
