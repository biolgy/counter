---
description: "Counter 模型中心、侧栏额度、会话卡片和项目面板。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-models

[English](README.md) | 中文

## 概述

模型中心合并模型目录、设置和凭据状态。API 和 CLI 共用来源列表。侧栏直接读取主机的额度快照。

在 Counter 中选择服务商模板会清空已输入的密钥和模型选择。批量操作只影响筛选结果。刷新会保留已选 ID，包括手动添加的模型。推理能力提示依据服务商明确返回的信息。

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


编辑现有 API 时，密钥留空会沿用已存凭据。仅替换密钥不会写配置。删除时只清理与来源标识匹配且可写的受管密钥。自定义引用会保留。

旧浏览器配置需要[主动导入](../../../docs/upgrade-guide/v0.3.0-rc.1/counter-model-hub/guide.zh.md)。只读部署允许检查模型源，禁止修改配置和运行 CLI 探测。

<a id="understand-the-implementation"></a>
## 理解实现

编辑器按打开时的版本提交改动字段，保留已有模型的扩展属性。版本冲突时关闭并重新打开编辑器。配置已保存而密钥写入失败时，重试仅写密钥。删除密钥后移除配置失败时，重试仅移除配置。

主机确认 CLI 和额度配置后，模型中心使用返回的配置并通知侧栏刷新。保存结果未确认时可重试，或取消并重新加载。模型卡片通过 `settings.models.provider-card` 按适配器命名空间加载扩展。页末扩展使用 `settings.models.footer`。

<a id="further-exploration"></a>
## 进一步探索

[设置服务](../ui-settings/README.zh.md)维护配置视图。[Web 应用](../../bundle/web-app/README.zh.md)提供 CLI 和额度服务。

<a id="model-experience"></a>
## 模型体验

无。此包注册客户端视图，不向模型添加输入。

#### KV Cache 影响

无。此包不组装模型请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 新增 API 需要 `llm-pi-ai` 提供协议定义。设置、密钥和额度分别写入，无法统一回滚。

<a id="dev-note"></a>
### 开发备注

使用 `pnpm run test:counter` 验证模型中心及主机服务。
