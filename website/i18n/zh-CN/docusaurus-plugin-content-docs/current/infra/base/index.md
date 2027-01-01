---
sidebar_position: 1
title: SAIL Infra Stack
description: 核心基础设施组件和 sail-infra-stack 工具。
---

# SAIL Infra Stack

SAIL Infra Stack 是 AI Stack for SAIL 的基础设施层。`sail-infra-stack` CLI 用于打包固定版本的组件 Chart 并生成部署产物。CLI 及其 Go 模块位于本仓库的 `infra/` 目录，文档网站仍是本仓库的主要内容。

## 组件

| 组件 | 作用 |
| --- | --- |
| [sail-infra-stack](./sail-infra-stack.md) | 构建并验证自包含的基础设施部署包。 |
| [device-plugin-for-sail](./device-plugin-for-sail.md) | 发现 SAIL 加速器，并向 Kubernetes 提供资源分配能力。 |
| [node-problem-detector-for-sail](./node-problem-detector-for-sail.md) | 为 SAIL 基础设施提供节点问题检测组件。 |
| [device-exporter-for-sail](./device-exporter-for-sail.md) | 向兼容 Prometheus 的监控系统公开 SAIL 加速器遥测数据。 |
| [scheduler-for-sail](./scheduler-for-sail.md) | 提供 SAIL 调度功能。 |
| [go-hgml](./go-hgml.md) | 为 SAIL 管理库提供 Go 绑定。 |

仓库中的清单固定了 Chart 版本、摘要、部署层级和命名空间。构建可部署的部署包前，必须将占位摘要替换为经过验证的产物摘要。
