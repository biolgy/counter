---
kind: upgrade-guide
description: Counter 停止自动导入仅存于浏览器的 CLI 命令和额度配置。
---

# Counter 模型设置

[English](guide.md) | 中文

## 变更

旧客户端会在主机配置为空时自动复制浏览器里的 `counter.model-hub.extras.v3`。Counter 现在需要用户主动导入。主机上已有的 `$DSH_HOME/counter-model-hub.json` 优先。

## 迁移

1. 使用原来保存命令的浏览器配置，在可写主机上打开设置 → 模型。
2. 如果主机还没有 CLI 或额度配置，请确认信任这些命令后选择「从当前浏览器导入 CLI 命令和额度配置」。主机已有配置时，请逐项添加缺少的来源。
3. 重新打开模型设置，确认 CLI 来源和额度配置符合预期。保存失败时可重试，或取消并重新加载主机数据。
