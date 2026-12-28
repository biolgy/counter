<div align="center">

# Counter · Beta

**让昂贵的模型做值得昂贵的事。**

把编程 CLI 和模型 API 接到同一个桌面工作区，跨对话、跨仓库继续开发。

[English](README.md) · **简体中文** · [下载安装](https://github.com/biolgy/counter/releases) · [从源码启动](#从源码启动) · [使用指南](docs/user/index.zh.md)

</div>

![Counter 桌面工作区，包含主仓库、可写插件库和只读参考库](docs/images/counter.png)

找一个按钮的实现，值得让最贵的模型读遍仓库吗？

在 Counter 里，你可以让便宜的模型先找代码，让擅长推理的模型做架构取舍，再让熟悉前端的模型出设计稿。**你只管说要做什么，AI 根据任务决定何时换角色、分头探索，或把工作交给另一个模型。** 全程留在同一个窗口。

## Flow · 你定分工，AI 自己交接

编程 CLI 也能主持主对话。打开 **Flow**，给每个角色选 CLI 或 API、模型和支持的推理档位。比如让 DeepSeek 负责调研，主对话用 High，UI 设计用 Medium。你可以按能力分工，也可以让几个角色共用同一模型。

![Flow 中的 Main、Developer、Research、UI Designer 和常驻 Atlas，右侧正在配置 UI Designer](docs/images/flow.png)

| AI 可以怎么做 | 什么时候用 | 上下文如何处理 |
| --- | --- | --- |
| **Switch** 切换角色 | 从方案讨论进入设计或实现 | 在当前对话接手，沿用已有进度 |
| **Fork** 分支探索 | 两条方案都依赖刚才的讨论 | 从当前对话分出子任务，保留原模型和推理档位，独立探索后汇报 |
| **Subagent** 独立委派 | 调研、审查等边界明确的工作 | 按角色配置另开上下文，只交代任务和必要背景，结果回到主对话 |

**切换时，你能看到谁接手了。** 下图是主对话转交 UI Designer 后留下的记录。即使 CLI 自己完成压缩，重新打开对话仍能看到这次交接。

![Main 切换至使用 Gemini Helium Low 的 UI Designer，并标记已压缩](docs/images/switch.png)

同一来源、同一模型只换角色或推理档位时，Counter 原地切换，保留可复用的上下文前缀。实际 KV 缓存命中由服务端决定。切换模型或来源时，Counter 自动交接任务，按上下文长度和接入能力决定是否先压缩。CLI 保留自己的运行循环。

## Atlas · 让主模型从正确的几行代码开始

> 侧栏里的额度是从哪里获取、又在哪里显示的？

把大范围检索交给低成本的只读 Atlas。它可以查多个仓库、搜索符号、利用 Timeline 关联的实现记录，返回文件、行号和调用关系。主对话据此按需读源码，搜索日志和无关文件留在调研会话里。

![切换到 Research 后，主对话列出了额度服务的读取、刷新和路由入口](docs/images/research.png)

这次在 Counter 自己的代码中，调研结果指向 [getSnapshots](packages/bundle/web-app/src/counter-quota-service.ts#L813) 和 [refreshAll](packages/bundle/web-app/src/counter-quota-service.ts#L849)。要改显示方式，可以直接看 [侧栏组件](packages/client/ui-settings-models/src/client/CounterSidebarQuota.tsx#L295)。

## Timeline · 换个对话，项目不用从头讲

“额度必须由服务商提供，不能从 Token 数反推。” 在 Timeline 里确认一次，就可以让这条约束跟着项目走。

![Timeline 总览展示项目约束、阶段进度、下一项任务和近期决定](docs/images/timeline.png)

Timeline 把任务、决定和实现记录放在一起。新对话可以接着未完成的任务做，相关约束会随任务进入上下文。关联到代码的实现记录也能供 Atlas 后续检索，减少手动维护交接文档的工作。

<details>
<summary>查看这次开发留下的决策时间轴</summary>

![时间轴记录额度来源、切换可见性和 CLI 登录复用三项决定](docs/images/history.png)

</details>

## UI Design · 先点给 AI 看，再改代码

“把剩余额度放在最显眼的位置。” 打开交互稿，点中那个数字，直接在旁边写下要求。试完不同状态、确认版本，再进入实现。

![在用量面板设计稿中选中剩余额度并添加批注](docs/images/design.png)

## 一个入口，接上已有的订阅和 API

在 **设置 → 模型** 中，选择已安装的 CLI，或用服务商模板填写 API 地址、密钥并获取模型列表。其他 CLI 可以从[接入模板](packages/bundle/web-app/src/cli-templates/TEMPLATE.example.json)开始适配。

| 本机 CLI 探测与导入 | API 模板与模型获取 |
| --- | --- |
| ![Antigravity、Codex 和 Claude Code](docs/images/cli.png) | ![OpenRouter API 导入表单](docs/images/api.png) |

<img align="right" width="262" src="docs/images/quota.png" alt="Antigravity CLI 的每周和五小时额度、重置时间与刷新按钮">

### 切换前，先看还有多少额度

点开侧栏的用量面板，查看不同模型组的剩余额度和重置时间，也可以手动刷新。API 来源可选配额度查询。

支持的查询方式、时间窗口和字段由服务商与接入模板决定。

<br clear="right">

## 多仓库 · 一起开发，分别授权

把主应用、插件和参考代码放在同一个工作区。用 `@app`、`@plugins`、`@docs` 指明范围，AI 也能看到每个目录的权限。**新附加目录默认可读写**，只供参考的仓库请设为只读。

<p align="center"><img width="540" src="docs/images/workspace.png" alt="插件库可读写，参考库只读"></p>

## 下载安装

在仓库的 [**Releases**](https://github.com/biolgy/counter/releases) 页面打开最新的 **Beta**，展开 **Assets**，按系统下载。GitHub 自动生成的 Source code 压缩包仅含源码。

| 系统 | 安装包文件名结尾 | 安装方式 |
| --- | --- | --- |
| Windows x64 | `win-x64-unsigned.exe` | 运行安装程序 |
| Mac · Apple 芯片 | `mac-arm64-unsigned.dmg` | 打开磁盘映像，将 Counter 拖入「应用程序」 |
| Mac · Intel | `mac-x64-unsigned.dmg` | 打开磁盘映像，将 Counter 拖入「应用程序」 |

测试版未使用发行商证书签名，也未经过 Apple 公证，系统可能显示安全提醒。安装前请核对同一版本附带的 `SHA256SUMS.txt`。

## 从源码启动

在仓库根目录使用 Node.js 24.22.3 或更新的 24.x，以及 pnpm 11.28.5。

```sh
pnpm install
pnpm run dev:desktop
```

打开 **设置 → 模型** 添加来源，创建工作区，再在 **Flow** 里选择主模型和 Atlas。第一次可以直接问「这个项目的登录入口在哪里？先定位，不改代码」。

Beta 截图来自 Counter 桌面开发版。项目任务、决策和设计稿内的金额使用演示数据，额度弹窗来自实际 CLI 查询。不同接入的可用功能会有差异。

## 致谢与许可

Counter 是基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 独立开发的衍生项目。上游以 Cordis 组织模块，Counter 沿用了其 Agent Loop、插件体系和会话基础设施，在此基础上开发了桌面工作区、CLI 与 API 接入、Flow、Atlas、Timeline 和 UI Design。项目由 Counter 独立维护，与 DeepSeek 官方发布无关。

[MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
