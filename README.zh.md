<div align="center">

# Counter · Beta

**让昂贵的模型做值得昂贵的事。**

Counter 是一款面向 macOS 和 Windows 的开源 AI 编程桌面应用。把编程 CLI 和模型 API 接到同一个工作区，跨对话、跨仓库继续开发。

[English](README.md) · **简体中文** · [下载安装](https://github.com/biolgy/counter/releases) · [快速上手](#快速上手) · [从源码启动](#从源码启动) · [使用指南](docs/user/index.zh.md)

</div>

你有一个编程 CLI 的订阅，也有便宜的 API。想让一个模型定方案，另一个模型写代码，往往得换窗口、复制文件路径，再解释一遍刚才为什么这么决定。

**在 Counter 里，一条主对话就能走完整个开发过程。** 你决定有哪些模型可用，AI 根据任务选择直接执行、切换角色或并行探索。下一次打开项目，之前确认的决定还在。

![Counter 桌面工作区，包含主仓库、可写插件库和只读参考库](docs/images/counter.png)

## 多模型协作，为什么从一条主对话开始？

同时派出五个智能体可以缩短等待时间。代价是五份任务背景、可能重复的搜索，以及主模型读报告和整合结果的开销。连续的规划、设计和实现尤其适合由同一条主线分阶段推进。

```mermaid
flowchart LR
    A["方案 · High"] -->|Switch| B["设计 · Medium"]
    B -->|Switch| C["实现 · Helium"]
    C -->|Switch| D["审查 · High"]
```

遇到已经定位的小改动，直接完成往往更快。只有真正需要独立上下文或并行探索时，才值得额外开一个会话。图中是可配置的分工示例，具体调用由模型决定。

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

### 两条方案都值得试，怎么避免从头调查？

```mermaid
flowchart LR
    A["已经读过的代码与讨论"] --> B["Main · 继续实现"]
    A --> C["Fork · 验证另一条路径"]
    C -->|结果| B
```

Fork 是带有 `fork: true` 的子任务。它沿用主模型和推理等级，并在适配器支持时利用原生会话分支。并行写入可通过 Git Worktree 隔离。共享前缀给了服务商复用 KV Cache 的机会，每条分支的新增推理与输出仍会计费。

如果只需要一个独立的代码审查意见，可以向 Subagent 提供变更范围和验收标准，让它按 Reviewer 的模型配置工作。无需让审查者继承整个设计过程。

## Atlas · 让主模型从正确的几行代码开始

> 侧栏里的额度是从哪里获取、又在哪里显示的？

把大范围检索交给低成本的只读 Atlas。它可以查多个仓库、搜索符号、利用 Timeline 关联的实现记录，返回文件、行号和调用关系。主对话据此按需读源码，搜索日志和无关文件留在调研会话里。

![切换到 Research 后，主对话列出了额度服务的读取、刷新和路由入口](docs/images/research.png)

这次在 Counter 自己的代码中，调研结果指向 [getSnapshots](packages/bundle/web-app/src/counter-quota-service.ts#L813) 和 [refreshAll](packages/bundle/web-app/src/counter-quota-service.ts#L849)。要改显示方式，可以直接看 [侧栏组件](packages/client/ui-settings-models/src/client/CounterSidebarQuota.tsx#L295)。

```mermaid
flowchart LR
    A["主对话提出问题"] --> B["Atlas 独立搜索"]
    B --> C["返回文件、符号、行号"]
    C --> D["主模型按需读代码"]
```

<details>
<summary>成本分析 · 什么时候值得调用 Atlas 或切换模型？</summary>

假设直接搜索需要主模型处理 S 个搜索 Token，Atlas 返回 I 个索引 Token，两种方式最终都要读相同的目标代码。用 Pₘ 和 Pₐ 表示两个模型的平均单位成本，用 H 表示额外的初始化与交接费用。只有当下面的条件成立，转交检索才更便宜。

**S × (Pₘ − Pₐ) > I × Pₘ + H**

同理，阶段性切换能省下的执行费用要超过压缩、交接和可能的返工费用。已经知道文件和行号时，直接读取就好。Atlas 减少的是主对话承担的检索工作，所有模型合计的 Token 数可能上升。

这是简化的成本模型。真实结果还取决于输入与输出价格、缓存命中、订阅限额和工具重试。Beta 尚无可引用的节省比例。

</details>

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

### 后续更新

在安装版打开 **设置 → 通用 → 版本更新**，选择 Beta 或 Stable。默认自动检查，点击下载后，Counter 会校验发布签名与文件哈希。运行任务结束后再确认安装。Mac 请从「应用程序」启动，ZIP 由更新器使用。系统若阻止替换，请从 Releases 下载完整安装包。旧版没有更新入口时，需要先手动升级一次。

## 快速上手

1. **先导入模型。** 在「设置 → 模型」导入已登录的 CLI 并选择模型，或填写 API 地址和密钥、获取模型并保存。一个来源就能开始。
2. **创建工作区。** 选择主仓库，添加需要一起读写的目录。把只作参考的文件夹设为只读。
3. **配置 Flow。** 点击每个角色，在右侧选择来源与模型。先配置 Main，再为 Atlas 选择低成本模型。Developer 和 Research 可以沿用 Main，UI Designer 可以选择擅长视觉的模型。推理等级选项取决于来源。
4. **在 Main 对话里调整分工。** 例如「保留现有角色，增加 Reviewer，负责检查修改是否违反 Timeline 中的约束。Research 负责调研，Developer 负责落盘。」打开 Flow 检查结果，为新角色绑定已导入的模型。Main 也可以按要求恢复历史分工。

**试一次能核对结果的任务**

> 请定位这个项目里登录失败后显示错误提示的代码。范围不清楚时让 Atlas 帮忙。给我文件、行号和触发条件，先不要改代码。

点击返回的代码位置，检查是否命中真实实现。再把一条你希望保留的约束确认到 Timeline，开启新会话继续同一任务。你可以直接核对 AI 是否遵循了它。

## 架构与证据

API 模型运行在 Harness 的 Agent Loop 中。编程 CLI 保留原生循环，Counter 通过桥接层展示会话、工具活动与结果，并通过 MCP 暴露协作工具。不同 CLI 的图片、原生分支、压缩和额度支持取决于适配器。

[Flow](packages/bundle/web-app/src/counter-flow-tools.ts) · [Switch](packages/bundle/web-app/src/counter-role-handoff.ts) · [Fork & Subagent](packages/bundle/web-app/src/counter-subagent-v3.ts) · [CLI bridge](packages/bundle/web-app/src/counter-cli-hub.ts) · [Timeline & Atlas](packages/counter/project/src/store.ts) · [Updater](apps/desktop/src/updater/service.ts) · [Release guide](docs/releasing.md)

## 从源码启动

在仓库根目录使用 Node.js 24.22.3 或更新的 24.x，以及 pnpm 11.28.5。

```sh
pnpm install
pnpm run dev:desktop
```


Beta 截图来自 Counter 桌面开发版。项目任务、决策和设计稿内的金额使用演示数据，额度弹窗来自实际 CLI 查询。不同接入的可用功能会有差异。

## 致谢与许可

Counter 是基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 独立开发的衍生项目。上游以 Cordis 组织模块，Counter 沿用了其 Agent Loop、插件体系和会话基础设施，在此基础上开发了桌面工作区、CLI 与 API 接入、Flow、Atlas、Timeline 和 UI Design。项目由 Counter 独立维护，与 DeepSeek 官方发布无关。

[MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
