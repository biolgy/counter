---
description: "Counter 项目记录、版本化资产与任务上下文的 SQLite 存储。"
kind: "package-reference"
---

# @counter/project

[English](README.md) | 中文

## 概述

项目存储维护任务、资产版本、执行记录和上下文包。桌面打包从已编译的 `lib` 目录收集此私有包。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包


通过 `CounterProjectStore` 读取项目。完成操作后调用 `close()` 释放 SQLite 连接。

Counter Host 服务通过 `COUNTER_ENV`、`resolveCounterRuntimeHome` 和 `resolveCounterDataFilePath` 解析数据文件。规范变量 `COUNTER_RUNTIME_HOME` 优先于旧版 `DSH_HOME` 别名；空白值会被忽略，波浪号形式按用户主目录展开，未设置运行主目录时默认使用 `~/.counter`。`resolveCounterDataFilePath` 仅接受运行主目录下的直接子文件名，拒绝空名、`.`、`..` 和路径分隔符。

<a id="understand-the-implementation"></a>
## 理解实现

`buildContextPack` 保存任务修订、绑定的资产版本和补充引用。执行记录通过包 ID 关联任务快照。

<a id="further-exploration"></a>
## 进一步探索

[Flow 委派](../../bundle/web-app/src/counter-flow-delegation.ts)将上下文包组装成角色任务。

<a id="model-experience"></a>
## 模型体验

### 委派上下文

#### 模型所见

角色收到目标、验收条件、`l1.constraints` 和允许修改的范围。上下文包哈希覆盖委派使用的去重约束。

#### Token 影响

约束和补充引用增加输入长度。存储预算字段本身不会截断输入。

#### KV Cache 影响

任务版本或包 ID 变化会改变委派消息前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 旧包可能缺少在保存后追加的约束。历史记录保持原样。

<a id="dev-note"></a>
### 开发备注

运行 `pnpm run test:counter` 检查存储和委派。
