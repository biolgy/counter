---
description: "Counter 客户端组件和 Design 预览运行时。"
kind: "package-reference"
---

# @counter/ui

[English](README.md) | 中文

## 概述

Counter 桌面端与 Design 预览共享 shadcn/ui 控件和 AI Elements。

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


客户端从 `@counter/ui/client` 导入组件。模型中心使用 Select 选择协议，Checkbox 选择模型，Textarea 编辑额度脚本，AlertDialog 确认删除。

<a id="understand-the-implementation"></a>
## 理解实现

桌面端和隔离预览从 [primitives.ts](src/client/primitives.ts) 共享基础组件。设计稿从 `@counter/ui/client` 导入组件时才加载 Counter 主题。聊天卡片、Timeline、当前稿和对照稿跟随桌面明暗模式。沙箱不导出插件入口与演示样例。

Tailwind 扫描此包及 counter-ui.css 列出的设置模块。桌面快捷键面板使用 new-york-v4 目录中的 [shadcn/ui Kbd 与 KbdGroup](https://ui.shadcn.com/docs/components/radix/kbd)，调整了本地导入和键盘元素的属性类型。共享样式使用 Counter 颜色变量并支持减少动态效果。标准构建同时输出 `@counter/ui/sandbox-runtime`，供 Design 预览加载。macOS 标题栏使用共享的 Button 和 PanelLeft 图标。桌面运行时包含编译后的私有组件包和 Design 沙箱。

<a id="further-exploration"></a>
## 进一步探索

[模型中心](../ui-settings-models/README.zh.md)负责配置和凭据状态。[Web 应用](../../bundle/web-app/README.zh.md)负责预览装配。

<a id="model-experience"></a>
## 模型体验

### 客户端组件

#### 模型所见

`@counter/ui/client` 组件在浏览器中渲染，不写入模型消息。

#### Token 影响

渲染不消耗模型 Token。

#### KV Cache 影响

无。此包不组装模型请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- Design 沙箱仅提供选定图标和有限的动效支持。

<a id="dev-note"></a>
### 开发备注

运行 `pnpm run build` 可同时检查客户端和预览产物。

Host 以文本形式读取编译后的 Design 沙箱。React、Radix 和样式库在构建浏览器资源时使用，桌面安装只需编译产物。
